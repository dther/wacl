/*
 * Linked into the build that `make test-upstream` uses. Much of Tcl's test
 * suite pokes at the C API through commands from tclTest.c and friends, and
 * skips those tests if the commands aren't there. This makes them loadable
 * in every interpreter, the way Tcl's own tcltest binary does.
 */
#include <tcl.h>
#include <emscripten.h>

extern Tcl_PostInitProc TcltestStaticInit;

__attribute__((constructor)) static void
AddTestCommands(void)
{
    Tcl_RegisterPostInitProc(TcltestStaticInit, NULL);
}

EMSCRIPTEN_KEEPALIVE int
EvalTestFile(Tcl_Interp *interp, Tcl_Obj *path)
{
    return Tcl_FSEvalFile(interp, path);
}
