#include <tcl.h>
#include <limits.h>
#include <poll.h>
#include <string.h>
#include <emscripten.h>
#include "surftcl.h"

/*
 * Main-thread notifier for SurfTcl.
 *
 * On the web the JS event loop owns the bottom of the stack; Tcl is a
 * guest of it, not the other way round. So Tcl must never *block* waiting
 * for an event — there is no thread to wake it, and a blocking wait would
 * freeze the page. This notifier therefore refuses to block: its
 * waitForEvent returns immediately. Instead the page gives Tcl a turn once a
 * frame (SurfTcl_TakeTurn in surftclAppInit.c), and Tcl services whatever is
 * ready without waiting for more.
 *
 * What this buys, beyond not freezing: `vwait`/blocking `Tcl_DoOneEvent`
 * fail *fast* and *honestly*. With nothing to block on, DoOneEvent returns
 * 0 after a single empty pass and vwait raises `TCL EVENT NO_SOURCES`
 * ("would wait forever") instead of hanging the tab. That is the correct
 * answer on the main thread: you cannot vwait on an event that only the
 * JS loop (which this very call is blocking) could ever produce. Bind a
 * fileevent / after callback instead.
 *
 * Most of a notifier's job is done elsewhere. Channels owned by the page post
 * their readability onto Tcl's generic event queue (Tcl_QueueEvent via
 * `chan postevent` / Tcl_NotifyChannel), and `after` timers live on Tcl's
 * own timer queue — both of which Tcl_DoOneEvent drains on its own,
 * regardless of the platform notifier. What's left is anything with a file
 * descriptor: it can't announce that it's ready, so it has to be asked. An
 * ordinary file always is.
 */

typedef struct FileHandler {
    struct FileHandler *next;
    int fd;
    int mask;                   /* what the channel wants to hear about */
    int readyMask;              /* what its queued event is for, or 0 */
    Tcl_FileProc *proc;
    void *clientData;
} FileHandler;

/* Holds a descriptor rather than a FileHandler, which may be deleted first. */
typedef struct FileEvent {
    Tcl_Event header;
    int fd;
} FileEvent;

static FileHandler *fileHandlers = NULL;

/* Where SurfTcl_NextTimer wants its answer, while it's asking. */
static int *nextTimerPtr = NULL;

static void *SurfTclInitNotifier(void)            { return NULL; }
static void  SurfTclFinalizeNotifier(void *cd)    { (void) cd; }
static void  SurfTclAlertNotifier(void *cd)       { (void) cd; }
static void  SurfTclServiceModeHook(int mode)     { (void) mode; }

/* Tcl keeps its own timer queue; the notifier timer hint is irrelevant
 * because we never sleep on it. */
static void  SurfTclSetTimer(const Tcl_Time *t)   { (void) t; }

static FileHandler *
FindFileHandler(int fd)
{
    FileHandler *handler = fileHandlers;

    while (handler != NULL && handler->fd != fd) {
        handler = handler->next;
    }
    return handler;
}

static int
FileEventProc(Tcl_Event *evPtr, int flags)
{
    FileHandler *handler;
    int mask;

    if (!(flags & TCL_FILE_EVENTS)) {
        return 0;
    }
    handler = FindFileHandler(((FileEvent *) evPtr)->fd);
    if (handler != NULL) {
        mask = handler->readyMask & handler->mask;
        handler->readyMask = 0;
        if (mask) {
            handler->proc(handler->clientData, mask);   /* may delete it */
        }
    }
    return 1;
}

/*
 * Returns how many events it queued. A file whose last event is still waiting
 * doesn't count: a caller that isn't servicing file events would take it for
 * progress, and come back for more forever.
 */
static int
QueueReadyFiles(void)
{
    FileHandler *handler;
    int queued = 0;

    for (handler = fileHandlers; handler != NULL; handler = handler->next) {
        struct pollfd pfd = { .fd = handler->fd };
        FileEvent *ev;
        int ready = 0;

        if (handler->mask & TCL_READABLE) {
            pfd.events |= POLLIN;
        }
        if (handler->mask & TCL_WRITABLE) {
            pfd.events |= POLLOUT;
        }
        if (poll(&pfd, 1, 0) <= 0) {
            continue;
        }
        if (pfd.revents & (POLLIN | POLLHUP | POLLERR)) {
            ready |= TCL_READABLE;
        }
        if (pfd.revents & (POLLOUT | POLLERR)) {
            ready |= TCL_WRITABLE;
        }
        ready &= handler->mask;
        if (ready && !handler->readyMask) {
            ev = (FileEvent *) Tcl_Alloc(sizeof(FileEvent));
            ev->header.proc = FileEventProc;
            ev->fd = handler->fd;
            Tcl_QueueEvent(&ev->header, TCL_QUEUE_TAIL);
            queued++;
        }
        handler->readyMask |= ready;
    }
    return queued;
}

/*
 * Never block — but the *way* we decline matters. When Tcl wants to block
 * indefinitely (timePtr == NULL: "wait until something happens"), we must
 * return -1, the notifier's "can't wait, would deadlock" signal — the same
 * value the stock select notifier returns when it has no fds and no timeout
 * (tclSelectNotfy.c). That makes a blocking Tcl_DoOneEvent give up at once,
 * so vwait raises NO_SOURCES instead of spinning forever. (Returning 0 here
 * instead means "timed out, nothing happened," which a blocking DoOneEvent
 * reads as "try again" — an infinite busy-loop that hangs the page.)
 *
 * For a finite timeout (a poll, e.g. Tcl_DoOneEvent under TCL_DONT_WAIT
 * hands us a zero Tcl_Time), 0 is correct: we polled, fall through to
 * whatever that queued.
 */
static int
SurfTclWaitForEvent(const Tcl_Time *timePtr)
{
    if (nextTimerPtr != NULL) {
        if (timePtr == NULL) {
            *nextTimerPtr = -1;
        } else if (timePtr->sec >= INT_MAX / 1000) {
            *nextTimerPtr = INT_MAX;
        } else {
            /* Rounded up. Coming back too early would mean waiting again. */
            *nextTimerPtr = (int) (timePtr->sec * 1000 + timePtr->usec / 1000 + 1);
        }
        return -1;
    }
    /* Told to wait for a timer, Tcl comes straight back until it's due. */
    if (timePtr != NULL && (timePtr->sec || timePtr->usec) && SurfTcl_OutOfTime()) {
        return -1;
    }
    if (QueueReadyFiles() == 0 && timePtr == NULL) {
        // DEFER(better errors) "would wait forever" is the default error,
	// but the caller would benefit from receiving a more detailed error message
	// that directs them to the docs.
        return -1;
    }
    return 0;
}

/*
 * How many milliseconds until Tcl's next timer, or -1 if it hasn't got one.
 * The only way to find out is to offer to wait: Tcl says for how long.
 */
int
SurfTcl_NextTimer(void)
{
    int ms = 0;

    nextTimerPtr = &ms;
    Tcl_DoOneEvent(TCL_TIMER_EVENTS);
    nextTimerPtr = NULL;
    return ms;
}

static void
SurfTclCreateFileHandler(int fd, int mask, Tcl_FileProc *proc, void *cd)
{
    FileHandler *handler = FindFileHandler(fd);

    if (handler == NULL) {
        handler = (FileHandler *) Tcl_Alloc(sizeof(FileHandler));
        handler->fd = fd;
        handler->readyMask = 0;
        handler->next = fileHandlers;
        fileHandlers = handler;
    }
    handler->mask = mask;
    handler->proc = proc;
    handler->clientData = cd;
}

static void
SurfTclDeleteFileHandler(int fd)
{
    FileHandler **link;

    for (link = &fileHandlers; *link != NULL; link = &(*link)->next) {
        if ((*link)->fd == fd) {
            FileHandler *handler = *link;

            *link = handler->next;
            Tcl_Free(handler);
            return;
        }
    }
}

void
SurfTcl_InstallNotifier(void)
{
    Tcl_NotifierProcs np;
    memset(&np, 0, sizeof(np));
    np.initNotifierProc      = SurfTclInitNotifier;
    np.finalizeNotifierProc  = SurfTclFinalizeNotifier;
    np.alertNotifierProc     = SurfTclAlertNotifier;
    np.serviceModeHookProc   = SurfTclServiceModeHook;
    np.setTimerProc          = SurfTclSetTimer;
    np.waitForEventProc      = SurfTclWaitForEvent;
    np.createFileHandlerProc = SurfTclCreateFileHandler;
    np.deleteFileHandlerProc = SurfTclDeleteFileHandler;
    Tcl_SetNotifier(&np);
}
