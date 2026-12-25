#include <tcl.h>
#include <emscripten.h>

#include "surftcl.h"

/*
 * SurfTcl's JS bridge.
 *
 * Only integers cross between JS and C: pointers, lengths and return codes.
 * Emscripten will marshal a JS string for you, but it does so on the wasm
 * stack, and a string longer than the stack overwrites whatever comes after
 * it. So a string crosses as a Tcl_Obj, which lives on the heap: JS asks for
 * one of the right size and fills it in, or reads the bytes of one it was
 * handed. The encoding is JS's job, in js/surftcl-bootstrap.mjs.
 *
 * Which functions exist, and which interpreters may call them, is also
 * JS's business: a Tcl interpreter can call what it was granted and give up
 * a grant, but there is no way from here to obtain one.
 */

/* ------------------------------------------------- Tcl_Objs, for JS's use */

/*
 * Returns a Tcl_Obj with room for a string of the given length, or NULL if
 * there isn't the memory for it. JS owns a reference, and must write the
 * string through SurfTcl_GetObjRep before anything else sees the object.
 *
 * DEFER(better types) Making this a Tcl_ObjType, "SurfTcl_JsStringObjType," might be a good idea.
 */
Tcl_Obj *
SurfTcl_InitJsStringObj(int length)
{
    Tcl_Obj *obj = Tcl_NewObj();

    Tcl_IncrRefCount(obj);
    if (!Tcl_AttemptSetObjLength(obj, length)) {
        Tcl_DecrRefCount(obj);
        return NULL;
    }
    return obj;
}

char *
SurfTcl_GetObjRep(Tcl_Obj *obj)
{
    return Tcl_GetString(obj);
}

/* Only meaningful after SurfTcl_GetObjRep, which may have to generate the string. */
int
SurfTcl_GetObjLength(Tcl_Obj *obj)
{
    return (int) obj->length;
}

void
SurfTcl_ReleaseObj(Tcl_Obj *obj)
{
    Tcl_DecrRefCount(obj);
}

/* Returns a borrowed reference, or NULL if the key isn't there. */
Tcl_Obj *
SurfTcl_GetDictValue(Tcl_Obj *dict, Tcl_Obj *key)
{
    Tcl_Obj *value = NULL;

    Tcl_DictObjGet(NULL, dict, key, &value);
    return value;
}

/*
 * Evaluating from JS is a fresh start from outside Tcl, so it happens at
 * global scope, even if some proc further up the stack is what called into JS.
 */
int
SurfTcl_EvalObj(Tcl_Interp *interp, Tcl_Obj *script)
{
    return Tcl_EvalObjEx(interp, script, TCL_EVAL_GLOBAL);
}

const char *
SurfTcl_GetVersion(void)
{
    return SURFTCL_VERSION;
}

/*
 * Lets JS take the same path as an interpreter panic, which also keeps the
 * panic path testable. Does not return.
 */
void
SurfTcl_Panic(Tcl_Obj *message)
{
    Tcl_Panic("%s", Tcl_GetString(message));
}

/* ------------------------------------------------------ ::surftcl::js::* */

EM_JS(int, CallBridgedJsFunction, (Tcl_Interp *interpPtr, int objc, Tcl_Obj *const *objv), {
    const { Interp, BridgedJsFunction, tclObjToString } = Module.SurfTcl;
    const interp = Interp.get(interpPtr);
    const words = Array.from({ length: objc }, (_, i) =>
        tclObjToString(HEAPU32[(objv >> 2) + i]));
    return interp._setResult(BridgedJsFunction._call(interp, ...words));
});

EM_JS(int, NameBridgedJsFunctions, (Tcl_Interp *interpPtr), {
    const { Interp, BridgedJsFunction } = Module.SurfTcl;
    const interp = Interp.get(interpPtr);
    return interp._setListResult(BridgedJsFunction.grantedTo(interp));
});

EM_JS(int, RevokeBridgedJsFunction, (Tcl_Interp *interpPtr, Tcl_Obj *handle), {
    const { Interp, BridgedJsFunction, tclObjToString } = Module.SurfTcl;
    const bridged = BridgedJsFunction.get(tclObjToString(handle));
    return bridged ? bridged.revoke(Interp.get(interpPtr)) : false;
});

static int
JsCallCmd(void *clientData, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[])
{
    int code;

    (void) clientData;
    if (objc < 2) {
        Tcl_WrongNumArgs(interp, 1, objv, "name ?arg ...?");
        return TCL_ERROR;
    }
    code = CallBridgedJsFunction(interp, objc - 1, objv + 1);
    return SurfTcl_CheckLimit(interp) == TCL_OK ? code : TCL_ERROR;
}

static int
JsNamesCmd(void *clientData, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[])
{
    (void) clientData;
    if (objc != 1) {
        Tcl_WrongNumArgs(interp, 1, objv, NULL);
        return TCL_ERROR;
    }
    return NameBridgedJsFunctions(interp);
}

static int
JsRevokeCmd(void *clientData, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[])
{
    (void) clientData;
    if (objc != 2) {
        Tcl_WrongNumArgs(interp, 1, objv, "name");
        return TCL_ERROR;
    }
    Tcl_SetObjResult(interp,
            Tcl_NewBooleanObj(RevokeBridgedJsFunction(interp, objv[1])));
    return TCL_OK;
}

int
SurfTcl_Init(Tcl_Interp *interp)
{
    Tcl_CreateNamespace(interp, "::surftcl",     NULL, NULL);
    Tcl_CreateNamespace(interp, "::surftcl::js", NULL, NULL);

    Tcl_CreateObjCommand(interp, "::surftcl::js::call",   JsCallCmd,   NULL, NULL);
    Tcl_CreateObjCommand(interp, "::surftcl::js::names",  JsNamesCmd,  NULL, NULL);
    Tcl_CreateObjCommand(interp, "::surftcl::js::revoke", JsRevokeCmd, NULL, NULL);

    if (SurfTcl_ChanInit(interp) != TCL_OK
            || Tcl_PkgProvide(interp, "surftcl", SURFTCL_VERSION) != TCL_OK) {
        return TCL_ERROR;
    }
    return Tcl_EvalFile(interp, "//zipfs:/lib/surftcl/init.tcl");
}
