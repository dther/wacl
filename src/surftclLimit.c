#include <tcl.h>
#include <emscripten.h>
#include "surftcl.h"

/*
 * Stops a script that would otherwise freeze the page.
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

EM_JS(int, OutOfTime, (Tcl_Interp *interp), {
    return Module.SurfTcl._outOfTime(interp);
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
    if (!OutOfTime(Ancestor(interp))) {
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

/*
 * Check now, whatever the count is. After a call to JS there's no knowing how
 * long it has been. And if that called back into the same interpreter, it may
 * have used up the count: a loop that keeps doing so would never be asked.
 */
int
SurfTcl_CheckLimit(Tcl_Interp *interp)
{
    int every, code;

    if (Tcl_InterpDeleted(interp) || !OutOfTime(Ancestor(interp))) {
        return TCL_OK;
    }
    every = Tcl_LimitGetGranularity(interp, TCL_LIMIT_TIME);
    Tcl_LimitSetGranularity(interp, TCL_LIMIT_TIME, 1);
    code = Tcl_LimitCheck(interp);
    Tcl_LimitSetGranularity(interp, TCL_LIMIT_TIME, every);
    return code;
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
 * The linker sends every call to Tcl_CreateInterp here, Tcl's own included
 * (--wrap, in the Makefile). Tcl has a hook for new interpreters, but it leaves
 * out safe ones.
 */
Tcl_Interp *__real_Tcl_CreateInterp(void);

Tcl_Interp *
__wrap_Tcl_CreateInterp(void)
{
    Tcl_Interp *interp = __real_Tcl_CreateInterp();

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
