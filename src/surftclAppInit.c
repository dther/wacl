#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <tcl.h>
#include <emscripten.h>
#include "surftcl.h"

/*
 * Panic handler. Control must never return to Tcl_Panic — it would fall
 * through to __builtin_trap and the page would see an opaque wasm abort
 * ("Aborted()") with the message lost. Instead the EM_ASM throw unwinds
 * straight through the wasm frames into JS, carrying the message as a
 * TclPanic. The abandoned wasm stack means the runtime is dead afterwards: a
 * panic is unrecoverable by design, and reloading the page is the recovery
 * path.
 *
 * The message buffer is static because a panic may be an allocator failing.
 */
static void
SurfTclPanicProc(const char *format, ...)
{
    static char msg[1024];
    va_list args;

    va_start(args, format);
    vsnprintf(msg, sizeof(msg), format, args);
    va_end(args);

    EM_ASM({
        throw Module.SurfTcl._panicked(UTF8ToString($0));
    }, msg);
}

/*
 * How long Tcl may go on starting events, each turn. There has to be a limit:
 * a file is always ready, so a script with a fileevent on one never runs out.
 */
#define TURN_MS 5

/*
 * The browser runs the event loop, and this is Tcl's part in it. Returns how
 * long until Tcl next has something to do, as SurfTcl_NextTimer does.
 */
int
SurfTcl_TakeTurn(void)
{
    double end = emscripten_get_now() + TURN_MS;

    while (Tcl_DoOneEvent(TCL_DONT_WAIT|TCL_ALL_EVENTS)) {
        if (emscripten_get_now() >= end) {
            return 0;
        }
    }
    return SurfTcl_NextTimer();
}

EM_JS(void, ForgetInterp, (void *clientData, Tcl_Interp *interp), {
    Module.SurfTcl.Interp._forget(interp);
});

/*
 * Turns a bare interpreter from Tcl_CreateInterp into a SurfTcl one. Every
 * SurfTcl.Interp made in JS comes through here; interpreters that Tcl makes
 * for itself with [interp create] don't, so they start out unable to reach
 * JS. A parent can lend them what it has with [interp alias].
 */
int
SurfTcl_AppInit(Tcl_Interp *interp)
{
    Tcl_CallWhenDeleted(interp, ForgetInterp, NULL);
    if (Tcl_Init(interp) != TCL_OK) {
        return TCL_ERROR;
    }
    return SurfTcl_Init(interp);

    // TODO(dther) we want to load `main.tcl` if it's present inside the zipfs
    // after *all initialisation* is done. Reason being:

    // The manpage of zipfs states that when asked to append a zip file to a
    // Tclsh binary, `zipfs mkimg` passes `main.tcl` to the application by a
    // mechanism I don't yet know.
    // `main.tcl` must be able to assume that all the necessary machinery
    // to bootstrap from a fresh Tclsh process is present. Namely,
    // core libraries loaded, the file system is coherent, packages are indexed,
    // and commands needed to extend further are all ready to go.
    // i.e., everything `SurfTcl_AppInit` has to do.

    // I want "give SurfTcl a zip file that would work on a desktop"
    // to be the idiomatic way to package applications for it,
    // so it saves shimming to follow the same behaviour.
}

/*
 * Prepares everything that interpreters share, but doesn't make one: that is
 * up to the page.
 */
int
main(void)
{
    Tcl_SetPanicProc(SurfTclPanicProc);
    SurfTcl_InstallNotifier();

    /*
     * Tcl's script library is a zip that the build embeds at /lib/tcl.zip.
     * On a desktop, Tcl finds it appended to the executable; here there is no
     * executable to append to, so mount it by hand where Tcl would have. This
     * happens before the first interpreter exists, and is announced through
     * the environment rather than a variable in one interpreter, so that every
     * interpreter finds it ([interp create] included) and so does the encoding
     * subsystem.
     */
    setenv("TCL_LIBRARY", "//zipfs:/lib/tcl/tcl_library", 1);
    Tcl_FindExecutable("surftcl");
    if (TclZipfs_Mount(NULL, "/lib/tcl.zip", "//zipfs:/lib/tcl", NULL) != TCL_OK
            || TclZipfs_Mount(NULL, "/lib/surftcl.zip", "//zipfs:/lib/surftcl", NULL) != TCL_OK) {
        Tcl_Panic("failed to mount the embedded script libraries");
    }
    SurfTcl_InstallMemoryLimit();
    return 0;
}
