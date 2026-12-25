/*
 * surftclChan.c — BridgeChans: byte FIFOs between the page and Tcl,
 * implemented as a C channel type.
 *
 * Tcl side:   surftcl::chan open NAME   -> a normal binary Tcl channel
 *             surftcl::chan names
 * JS side:    interp.channel(NAME)      -> a BridgeChannel { onData, onText, write, close }
 *
 * stdin, stdout and stderr are BridgeChans as well, shared by every interpreter.
 *
 * "Bridge" conveys it's owned by SurfTcl and shared across both JS and Tcl,
 * "Chan" conveys it's the Tcl C API's concept of a channel.
 *
 * Bytes cross the boundary as pointer+length, so the channel is byte-clean
 * including NUL. JS->Tcl bytes queue here in wasm memory; Tcl->JS bytes are
 * handed to the page synchronously from the output proc. Readability is
 * delivered by queueing a Tcl event (Tcl_QueueEvent -> Tcl_NotifyChannel),
 * never by notifying synchronously from the JS write path: dispatch stays
 * on the event loop (Tcl's next turn, or its own `update`), mirroring
 * how reflected-channel postevents behave.
 *
 * Names belong to the interpreter that opened the channel, and only JS keeps
 * track of them. JS and C refer to a channel by its BridgeChan pointer.
 *
 * Trust story: a channel is inert until the page attaches. Tcl may open
 * channels freely — output to an unattached channel is dropped, and input
 * only ever holds what the page chose to write — so unlike a JS function,
 * this command needs no host grant.
 */

#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <tcl.h>
#include <emscripten.h>
#include "surftcl.h"

#define CHAN_NAME_MAX 63

typedef struct ChunkNode {
    struct ChunkNode *next;
    Tcl_Size len;
    Tcl_Size off;               /* bytes [0, off) already consumed */
    unsigned char *bytes;
} ChunkNode;

typedef struct SurfTcl_BridgeChan {
    Tcl_Channel chan;
    ChunkNode *head, *tail;     /* pending JS->Tcl bytes */
    int watchMask;
    int notifyPosted;           /* a notify event is already queued */
    int jsClosed;               /* JS called close(): EOF after drain */
} SurfTcl_BridgeChan;

typedef struct ChanNotifyEvent {
    Tcl_Event header;
    SurfTcl_BridgeChan *rec;
} ChanNotifyEvent;

EM_JS(int, ChanIsOpen, (Tcl_Interp *interp, Tcl_Obj *name), {
    const { Interp, tclObjToString } = Module.SurfTcl;
    return Interp.get(interp).channelNames().includes(tclObjToString(name));
});

EM_JS(void, ChanOpened, (Tcl_Interp *interp, Tcl_Obj *name, SurfTcl_BridgeChan *rec), {
    const { Interp, BridgeChannel, tclObjToString } = Module.SurfTcl;
    new BridgeChannel(tclObjToString(name), rec, Interp.get(interp));
});

EM_JS(int, ChanNames, (Tcl_Interp *interpPtr), {
    const interp = Module.SurfTcl.Interp.get(interpPtr);
    return interp._setListResult(interp.channelNames());
});

EM_JS(void, ChanDeliver, (SurfTcl_BridgeChan *rec, const char *buf, int length), {
    Module.SurfTcl.BridgeChannel.get(rec)._deliver(HEAPU8.slice(buf, buf + length));
});

EM_JS(void, ChanClosed, (SurfTcl_BridgeChan *rec), {
    Module.SurfTcl.BridgeChannel.get(rec)._closed();
});

static int
ChanNotifyEventProc(Tcl_Event *evPtr, int flags)
{
    SurfTcl_BridgeChan *rec = ((ChanNotifyEvent *) evPtr)->rec;
    int mask = 0;

    if (!(flags & TCL_FILE_EVENTS)) {
        return 0;
    }
    rec->notifyPosted = 0;
    if ((rec->watchMask & TCL_READABLE)
            && (rec->head != NULL || rec->jsClosed)) {
        mask |= TCL_READABLE;
    }
    if (rec->watchMask & TCL_WRITABLE) {
        mask |= TCL_WRITABLE;   /* the page always accepts bytes */
    }
    if (mask) {
        Tcl_NotifyChannel(rec->chan, mask);     /* may close it: rec is gone */
    }
    return 1;
}

static int
IsNotifyEventFor(Tcl_Event *evPtr, void *rec)
{
    return evPtr->proc == ChanNotifyEventProc
            && ((ChanNotifyEvent *) evPtr)->rec == rec;
}

static void
QueueNotify(SurfTcl_BridgeChan *rec)
{
    ChanNotifyEvent *ev;

    if (rec->notifyPosted) {
        return;
    }
    rec->notifyPosted = 1;
    ev = (ChanNotifyEvent *) Tcl_Alloc(sizeof(ChanNotifyEvent));
    ev->header.proc = ChanNotifyEventProc;
    ev->rec = rec;
    Tcl_QueueEvent(&ev->header, TCL_QUEUE_TAIL);
}

/* ------------------------------------------------------ channel driver */

static int
ChanInput(void *instanceData, char *buf, int toRead, int *errorCodePtr)
{
    SurfTcl_BridgeChan *rec = (SurfTcl_BridgeChan *) instanceData;
    int copied = 0;

    while (copied < toRead && rec->head != NULL) {
        ChunkNode *ck = rec->head;
        Tcl_Size take = ck->len - ck->off;

        if (take > toRead - copied) {
            take = toRead - copied;
        }
        memcpy(buf + copied, ck->bytes + ck->off, take);
        ck->off += take;
        copied += take;
        if (ck->off == ck->len) {
            rec->head = ck->next;
            if (rec->head == NULL) {
                rec->tail = NULL;
            }
            Tcl_Free(ck->bytes);
            Tcl_Free(ck);
        }
    }
    if (copied == 0) {
        if (rec->jsClosed) {
            return 0;           /* drained and closed: real EOF */
        }
        *errorCodePtr = EAGAIN; /* empty but open: blocked, not EOF */
        return -1;
    }
    if ((rec->head != NULL || rec->jsClosed)
            && (rec->watchMask & TCL_READABLE)) {
        QueueNotify(rec);       /* leftovers keep the fileevent live */
    }
    return copied;
}

static int
ChanOutput(void *instanceData, const char *buf, int toWrite, int *errorCodePtr)
{
    SurfTcl_BridgeChan *rec = (SurfTcl_BridgeChan *) instanceData;

    (void) errorCodePtr;
    ChanDeliver(rec, buf, toWrite);
    return toWrite;
}

static void
ChanWatch(void *instanceData, int mask)
{
    SurfTcl_BridgeChan *rec = (SurfTcl_BridgeChan *) instanceData;

    rec->watchMask = mask;
    if (((mask & TCL_READABLE) && (rec->head != NULL || rec->jsClosed))
            || (mask & TCL_WRITABLE)) {
        QueueNotify(rec);
    }
}

static int
ChanClose(void *instanceData, Tcl_Interp *interp, int flags)
{
    SurfTcl_BridgeChan *rec = (SurfTcl_BridgeChan *) instanceData;

    (void) interp;
    if (flags != 0) {
        return EINVAL;          /* no half-close */
    }
    ChanClosed(rec);
    Tcl_DeleteEvents(IsNotifyEventFor, rec);
    while (rec->head != NULL) {
        ChunkNode *ck = rec->head;
        rec->head = ck->next;
        Tcl_Free(ck->bytes);
        Tcl_Free(ck);
    }
    Tcl_Free(rec);
    return 0;
}

static int
ChanBlockMode(void *instanceData, int mode)
{
    /*
     * Accept both modes; behavior is non-blocking either way. Reads on an
     * empty-but-open queue report EAGAIN honestly, and the notifier cannot
     * wait, so declared-blocking would change nothing but the label.
     */
    (void) instanceData;
    (void) mode;
    return 0;
}

static const Tcl_ChannelType bridgeChanType = {
    "surftclbridge",
    TCL_CHANNEL_VERSION_5,
    NULL,                       /* closeProc: not used any more */
    ChanInput,
    ChanOutput,
    NULL,                       /* seekProc: not used any more */
    NULL,                       /* setOptionProc */
    NULL,                       /* getOptionProc */
    ChanWatch,
    NULL,                       /* getHandleProc */
    ChanClose,                  /* close2Proc */
    ChanBlockMode,
    NULL,                       /* flushProc */
    NULL,                       /* handlerProc */
    NULL,                       /* wideSeekProc */
    NULL,                       /* threadActionProc */
    NULL,                       /* truncateProc */
};

/* ------------------------------------------------------- construction */

static int
ValidChanName(const char *name)
{
    size_t i;

    if (name[0] == '\0') {
        return 0;
    }
    for (i = 0; name[i] != '\0'; i++) {
        char c = name[i];

        if (i > CHAN_NAME_MAX - 1) {
            return 0;
        }
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
                || (c >= '0' && c <= '9') || c == '_' || c == '-')) {
            return 0;
        }
    }
    return 1;
}

static SurfTcl_BridgeChan *
CreateChan(const char *chanName, int mask)
{
    SurfTcl_BridgeChan *rec;

    rec = (SurfTcl_BridgeChan *) Tcl_Alloc(sizeof(SurfTcl_BridgeChan));
    memset(rec, 0, sizeof(SurfTcl_BridgeChan));
    rec->chan = Tcl_CreateChannel(&bridgeChanType, chanName, rec, mask);
    return rec;
}

static int
ChanOpenCmd(void *clientData, Tcl_Interp *interp,
            int objc, Tcl_Obj *const objv[])
{
    const char *name;
    char chanName[CHAN_NAME_MAX + 16];
    SurfTcl_BridgeChan *rec;

    (void) clientData;
    if (objc != 2) {
        Tcl_WrongNumArgs(interp, 1, objv, "name");
        return TCL_ERROR;
    }
    name = Tcl_GetString(objv[1]);
    if (!ValidChanName(name)) {
        Tcl_SetObjResult(interp, Tcl_ObjPrintf(
                "bad channel name \"%s\": must be [A-Za-z0-9_-], "
                "at most %d bytes", name, CHAN_NAME_MAX));
        Tcl_SetErrorCode(interp, "SURFTCL", "CHAN", "BADNAME", (char *) NULL);
        return TCL_ERROR;
    }
    if (ChanIsOpen(interp, objv[1])) {
        Tcl_SetObjResult(interp, Tcl_ObjPrintf(
                "channel already open: %s", name));
        Tcl_SetErrorCode(interp, "SURFTCL", "CHAN", "EXISTS", (char *) NULL);
        return TCL_ERROR;
    }
    snprintf(chanName, sizeof(chanName), "surftcl_%s", name);
    rec = CreateChan(chanName, TCL_READABLE | TCL_WRITABLE);
    ChanOpened(interp, objv[1], rec);
    Tcl_RegisterChannel(interp, rec->chan);
    Tcl_SetChannelOption(interp, rec->chan, "-translation", "binary");
    Tcl_SetChannelOption(interp, rec->chan, "-buffering", "none");
    Tcl_SetChannelOption(interp, rec->chan, "-blocking", "0");
    Tcl_SetObjResult(interp,
            Tcl_NewStringObj(Tcl_GetChannelName(rec->chan), -1));
    return TCL_OK;
}

static int
ChanNamesCmd(void *clientData, Tcl_Interp *interp,
             int objc, Tcl_Obj *const objv[])
{
    (void) clientData;
    if (objc != 1) {
        Tcl_WrongNumArgs(interp, 1, objv, NULL);
        return TCL_ERROR;
    }
    return ChanNames(interp);
}

int
SurfTcl_ChanInit(Tcl_Interp *interp)
{
    Tcl_CreateNamespace(interp, "::surftcl::chan", NULL, NULL);
    Tcl_CreateObjCommand(interp, "::surftcl::chan::open",
            ChanOpenCmd, NULL, NULL);
    Tcl_CreateObjCommand(interp, "::surftcl::chan::names",
            ChanNamesCmd, NULL, NULL);
    return Tcl_PkgProvide(interp, "surftcl::chan", SURFTCL_VERSION);
}

/* -------------------------------------------- JS-facing entry points */

/*
 * Make a BridgeChan one of Tcl's standard channels, and hand it to JS. Tcl
 * acquires these lazily, so doing it before the first interpreter exists is
 * all it takes to keep it away from Emscripten's devices. Those take output a
 * byte at a time, and can't tell "no input yet" from end-of-file.
 *
 * The options are the ones Tcl would have set, except that stdin can't block.
 * Once every interpreter has closed one it doesn't come back: as on a desktop,
 * Tcl gives its place to the next channel opened.
 */
SurfTcl_BridgeChan *
SurfTcl_OpenStdChan(int fd)
{
    static const struct {
        int type, mask;
        const char *name, *buffering, *profile, *blocking;
    } standard[] = {
        { TCL_STDIN,  TCL_READABLE, "stdin",  "line", "strict",  "0" },
        { TCL_STDOUT, TCL_WRITABLE, "stdout", "line", "strict",  "1" },
        { TCL_STDERR, TCL_WRITABLE, "stderr", "none", "replace", "1" },
    };
    SurfTcl_BridgeChan *rec = CreateChan(standard[fd].name, standard[fd].mask);

    Tcl_SetStdChannel(rec->chan, standard[fd].type);
    Tcl_RegisterChannel(NULL, rec->chan);
    Tcl_SetChannelOption(NULL, rec->chan, "-translation", "auto");
    Tcl_SetChannelOption(NULL, rec->chan, "-encoding", "utf-8");
    Tcl_SetChannelOption(NULL, rec->chan, "-profile", standard[fd].profile);
    Tcl_SetChannelOption(NULL, rec->chan, "-buffering", standard[fd].buffering);
    Tcl_SetChannelOption(NULL, rec->chan, "-blocking", standard[fd].blocking);
    return rec;
}

/*
 * Make room at the end of the queue for length bytes, which JS must write
 * before it does anything else. The reader is only told through the event
 * queue, so it can't look at them before then.
 */
unsigned char *
SurfTcl_ChanAppend(SurfTcl_BridgeChan *rec, int length)
{
    ChunkNode *ck = (ChunkNode *) Tcl_Alloc(sizeof(ChunkNode));

    ck->next = NULL;
    ck->len = length;
    ck->off = 0;
    ck->bytes = (unsigned char *) Tcl_Alloc(length);
    if (rec->tail != NULL) {
        rec->tail->next = ck;
    } else {
        rec->head = ck;
    }
    rec->tail = ck;
    if (rec->watchMask & TCL_READABLE) {
        QueueNotify(rec);
    }
    return ck->bytes;
}

/* The reader sees EOF once the queue drains. */
void
SurfTcl_ChanEnd(SurfTcl_BridgeChan *rec)
{
    rec->jsClosed = 1;
    if (rec->watchMask & TCL_READABLE) {
        QueueNotify(rec);
    }
}
