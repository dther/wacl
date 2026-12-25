#include <tcl.h>
#include <emscripten.h>
#include "surftcl.h"

/*
 * Stops a script that would otherwise freeze the page, or use up its memory.
 *
 * TIME
 *
 * Nothing in the browser can interrupt [while 1 {}]: whatever might do it is
 * waiting for its turn as well. But Tcl checks an interpreter's limits as it
 * goes along, and those can have a handler, which asks JS if the time is up.
 *
 * The obvious way is to give the interpreter a deadline, but it would have to
 * be moved for each call. Worse, a child made by [interp create] would keep a
 * copy of its parent's, and stop working for good once that had passed. So
 * every interpreter has a limit of 0 instead, which is always up, and a
 * handler that decides whether to believe it.
 *
 * A script can still set a real limit on a child, with [interp limit]. That
 * replaces this one.
 *
 * MEMORY
 *
 * When there's none left, Tcl panics, and then the whole runtime is dead. So
 * the script has to be stopped while there is still some to spare. Refusing to
 * give it more, past some limit, would only make the panic come sooner.
 *
 * Interpreters share one heap, and nothing records who asked for what. Whichever
 * is running gets the blame.
 */

/*
 * Tcl counts a command, or 64 instructions of bytecode, as one. Asking every 10
 * made calls to a proc a quarter slower, and every 50 is hardly noticeable. But
 * a loop of very slow commands will overrun by up to 50 of them, and nothing
 * can interrupt a command halfway.
 */
#define CHECK_EVERY 50

typedef struct Stopped {
    struct Stopped *next;
    Tcl_Interp *interp;
} Stopped;

static Stopped *stopped = NULL;
static Tcl_AsyncHandler overMemory = NULL;
static int stopForMemory = 0;
static int creating = 0, stopLater = 0;

EM_JS(int, OutOfTime, (Tcl_Interp *interp), {
    return Module.SurfTcl._outOfTime(interp);
});

EM_JS(int, OverMemoryLimit, (size_t size), {
    return (size >>> 0) > Module.SurfTcl.memoryLimit;
});

EM_JS(void, Stopping, (void), {
    Module.SurfTcl._stopping();
});

/* The one that JS knows about, for an interpreter that Tcl made. */
static Tcl_Interp *
Ancestor(Tcl_Interp *interp)
{
    while (Tcl_GetParent(interp) != NULL) {
        interp = Tcl_GetParent(interp);
    }
    return interp;
}

/*
 * Tcl has already marked the limit as exceeded, and nothing in the interpreter
 * can catch an error while it stays marked. Resetting the limit clears it.
 */
static void
ClearLimit(Tcl_Interp *interp)
{
    Tcl_LimitTypeReset(interp, TCL_LIMIT_TIME);
    Tcl_LimitTypeSet(interp, TCL_LIMIT_TIME);
}

static void
LimitHandler(void *clientData, Tcl_Interp *interp)
{
    Stopped *entry = stopped;

    (void) clientData;
    if (Tcl_LimitGetTime2(interp) != 0) {
        return;                 /* a script's own limit, and it is up */
    }
    if (!stopForMemory && !OutOfTime(Ancestor(interp))) {
        ClearLimit(interp);
        return;
    }
    while (entry != NULL && entry->interp != interp) {
        entry = entry->next;
    }
    if (entry == NULL) {
        entry = (Stopped *) Tcl_Alloc(sizeof(Stopped));
        entry->next = stopped;
        entry->interp = interp;
        Tcl_Preserve(interp);
        stopped = entry;
    }
}

/* Whatever the count is. */
static int
CheckNow(Tcl_Interp *interp)
{
    int every = Tcl_LimitGetGranularity(interp, TCL_LIMIT_TIME);
    int code;

    Tcl_LimitSetGranularity(interp, TCL_LIMIT_TIME, 1);
    code = Tcl_LimitCheck(interp);
    Tcl_LimitSetGranularity(interp, TCL_LIMIT_TIME, every);
    return code;
}

/*
 * After a call to JS there's no knowing how long it has been. And if that called
 * back into the same interpreter, it may have used up the count: a loop that
 * keeps doing so would never be asked.
 */
int
SurfTcl_CheckLimit(Tcl_Interp *interp)
{
    if (Tcl_InterpDeleted(interp) || !OutOfTime(Ancestor(interp))) {
        return TCL_OK;
    }
    return CheckNow(interp);
}

/* Whether to give up on waiting for an event. There's no telling who wants it. */
int
SurfTcl_OutOfTime(void)
{
    return OutOfTime(NULL);
}

/* Once the scripts have unwound, the interpreters are as good as before. */
void
SurfTcl_ResumeStopped(void)
{
    while (stopped != NULL) {
        Stopped *entry = stopped;

        stopped = entry->next;
        if (!Tcl_InterpDeleted(entry->interp)) {
            ClearLimit(entry->interp);
        }
        Tcl_Release(entry->interp);
        Tcl_Free(entry);
    }
}

/*
 * The linker sends malloc here (--wrap, in the Makefile) when it needs a bigger
 * heap. Marking a handler is all that's safe to do in the middle of a malloc.
 */
int __real_emscripten_resize_heap(size_t size);

int
__wrap_emscripten_resize_heap(size_t size)
{
    if (overMemory != NULL && OverMemoryLimit(size)) {
        Tcl_AsyncMark(overMemory);
    }
    return __real_emscripten_resize_heap(size);
}

/*
 * Tcl calls this between two commands. An ordinary error could be caught, and
 * the script would carry on. Tcl can cancel a script, but that also cancels
 * whatever the interpreter's children do next. So stop it as if it had run out
 * of time, and then say what really happened.
 */
static int
StopForMemory(void *clientData, Tcl_Interp *interp, int code)
{
    (void) clientData;
    if (creating) {
        stopLater = 1;
        return code;
    }
    if (interp == NULL) {
        return code;
    }
    Stopping();
    stopForMemory = 1;
    CheckNow(interp);
    stopForMemory = 0;
    Tcl_SetObjResult(interp, Tcl_NewStringObj("memory limit exceeded", -1));
    Tcl_SetErrorCode(interp, "TCL", "LIMIT", "MEMORY", NULL);
    return TCL_ERROR;
}

/*
 * For JS, before it calls into Tcl. Memory that the page took for itself, or that
 * the last script took as it finished, isn't the next script's fault.
 */
void
SurfTcl_ForgetMemoryUse(void)
{
    if (Tcl_AsyncReady()) {
        Tcl_AsyncInvoke(NULL, 0);
    }
}

void
SurfTcl_InstallMemoryLimit(void)
{
    overMemory = Tcl_AsyncCreate(StopForMemory, NULL);
}

/*
 * The linker sends every call to Tcl_CreateInterp here, Tcl's own included
 * (--wrap again). Tcl has a hook for new interpreters, but it leaves out safe
 * ones.
 *
 * Tcl runs a script or two to make one, and panics if they fail. So that's no
 * time to stop for lack of memory.
 */
Tcl_Interp *__real_Tcl_CreateInterp(void);

Tcl_Interp *
__wrap_Tcl_CreateInterp(void)
{
    Tcl_Interp *interp;

    creating = 1;
    interp = __real_Tcl_CreateInterp();
    creating = 0;
    if (stopLater) {
        stopLater = 0;
        Tcl_AsyncMark(overMemory);
    }

    Tcl_LimitAddHandler(interp, TCL_LIMIT_TIME, LimitHandler, NULL, NULL);
    Tcl_LimitSetGranularity(interp, TCL_LIMIT_TIME, CHECK_EVERY);
    Tcl_LimitTypeSet(interp, TCL_LIMIT_TIME);
    return interp;
}

/* For JS, since a function that gets redirected can't be exported as well. */
Tcl_Interp *
SurfTcl_CreateInterp(void)
{
    return Tcl_CreateInterp();
}
