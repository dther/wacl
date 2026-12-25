#include <tcl.h>
#include <string.h>
#include <stdint.h>
#include <emscripten.h>

#include "surftcl.h"

/*
 * SurfTcl's JS bridge.
 *
 * The page (JS side) registers JS functions by name; the inner interp calls
 * them as `::surftcl::js::call NAME ?ARG ...?`. Conventions:
 *
 *   - Args after NAME are passed varargs-style and arrive on the JS side
 *     as one array of strings. To pass a Tcl list as args, use
 *     `::surftcl::js::call NAME {*}$myList`. Argument count and type checking
 *     happen on the JS side; the C bridge stays type-blind.
 *   - The JS function returns either a bare value (becomes the Tcl result
 *     with TCL_OK), a [status, value] pair, or throws an Error (TCL_ERROR
 *     with the message). The five-name status convention (`ok`, `error`,
 *     `return`, `break`, `continue`), numeric codes, and errorCode-list
 *     handling all live in the JS shim — by the time we hear about a
 *     result on this side it is already a numeric return code plus a
 *     value string plus (optionally) an errorCode list.
 *   - Communication of the value/errorCode happens via a side channel the
 *     shim fills before returning. The function's own return value is the
 *     Tcl status code as an int.
 *
 * Registry: name → function-table index. JS hands us an Emscripten table
 * index (from Module.addFunction); we stash it in a hash. There is no
 * Tcl-side `register`. The host grants what the inner interp may call,
 * then optionally revokes capabilities (`eval` being the obvious one)
 * before running untrusted code — the polite-guest model.
 */

typedef int (*SurfTclJsFn)(int argc, const char **argv);

static Tcl_HashTable surftclJsRegistry;
static int           surftclJsRegistryInited = 0;

/* Result side channel — written by the JS shim, read by surftcl_JsCallCmd. */
// ----
// FIXME(dther) this is sort of absurd. If we're going to make a new Tcl_Obj every time anyway, we can have these be owned by SurfTcl_JsCallCmd and passed as pointers,
// not floating around in the wind as free state.
static Tcl_Obj *surftclJsResultValue     = NULL;  /* owned ref, or NULL */
static Tcl_Obj *surftclJsResultErrorCode = NULL;  /* owned ref, or NULL */
static void
surftcl_JsResetResult(void)
{
    if (surftclJsResultValue != NULL) {
        Tcl_DecrRefCount(surftclJsResultValue);
        surftclJsResultValue = NULL;
    }
    if (surftclJsResultErrorCode != NULL) {
        Tcl_DecrRefCount(surftclJsResultErrorCode);
        surftclJsResultErrorCode = NULL;
    }
}

void
SurfTcl_SetJsResultString(const char *s)
{
    if (surftclJsResultValue != NULL) Tcl_DecrRefCount(surftclJsResultValue);
    surftclJsResultValue = Tcl_NewStringObj(s ? s : "", -1);
    Tcl_IncrRefCount(surftclJsResultValue);
}

void
SurfTcl_AppendJsErrorCodeElement(const char *s)
{
    if (surftclJsResultErrorCode == NULL) {
        surftclJsResultErrorCode = Tcl_NewListObj(0, NULL);
        Tcl_IncrRefCount(surftclJsResultErrorCode);
    }
    Tcl_ListObjAppendElement(NULL, surftclJsResultErrorCode,
                             Tcl_NewStringObj(s ? s : "", -1));
}
// -----

// FIXME(dther) okay, here's the deal: we *do* need to have a buffer for results, and also arguments.
// In fact, we need a buffer for possibly __every string that's passed between JS and Tcl.__
// Emscripten handles string arguments by pushing them onto the stack, which isn't long enough
// to accomodate long strings, like Tcl scripts or JSON blobs, which are common things to pass as arguments in Tcl.
// I think the right way to handle this is that the JS side should be able to create Tcl_Objs in a constrained manner,
// using Tcl_NewObj and Tcl_AttemptSetObjLength, which is a way of asking for a Tcl_Obj of a specific size to use as a buffer.
// They should be immutable and copy-on-write.

// XXX All of the below "JsStringObj" functions should be wrapped up in like, one function/class on the JS side.
/*
 * SurfTcl_InitJsStringObj will return a newly created Tcl_Obj to which JS can write a string directly,
 * or NULL, indicating that there's not enough memory to store a string of the named length.
 * The JS side must, after receiving this memory, fill it with a string. See SurfTcl_GetStringRep.
 * If NULL is returned, no freeing is necessary, but the JS side must handle this error appropriately.
 *
 * This Tcl_Obj is expected to be passed as an argument to a later C function call.
 * This Tcl_Obj must be later freed with SurfTcl_FreeJsStringObj.
 *
 * DEFER(better types) Making this a Tcl_ObjType, "SurfTcl_JsStringObjType," might be a good idea.
 */
Tcl_Obj *
SurfTcl_InitJsStringObj(int length)
{
    Tcl_Obj *obj = Tcl_NewStringObj("", 0);
    int err = Tcl_AttemptSetObjLength(obj, length);
    if (err != 1) {
        Tcl_DecrRefCount(obj);
        return NULL;
    }

    Tcl_IncrRefCount(obj);
    return obj;
}

/*
 * SurfTcl_GetJsStringObjRep returns the string representation field of a Tcl_Obj, which JS may write to directly.
 *
 * __This should only ever be used on strings that were created using SurfTcl_InitStringObj,__
 * __and only ever once, before the JsStringObj is ever used.__
 */
char *
SurfTcl_GetJsStringObjRep(Tcl_Obj* obj)
{
    return Tcl_GetString(obj);
}

/*
 * SurfTcl_ReleaseJsStringObj decrements a JsStringObj's refcount.
 * It __must__ be called once JS strings are no longer being used by the JS side,
 * even if it results in ownership being transferred to the Tcl side.
 * 
 * That is to say, code that creates JsStringObjs __must__ be wrapped in `try/finally`,
 * with one `SurfTcl_ReleaseJsStringObj` for each `SurfTcl_InitJsStringObj`.
 */
void
SurfTcl_ReleaseJsStringObj(Tcl_Obj* obj)
{
    if (obj == NULL) return;
    Tcl_DecrRefCount(obj);
}

// TODO there's ONE MORE THING this needs to work, and it's a way to handle NUL bytes.
// Tcl's internal string representation is *ALMOST* UTF-8, except for NULs,
// which need to be represented with a surrogate pair.
// I haven't figured out if that goes here (see JsCallCmd2???)
// or on the JS side.

// ---
// TODO(dther) I'm trying to remove the functions below for the sake of the registry living on the JS side.
// The thing is, to do that, I need to be able to pass strings between Tcl and JS freely.
// And to do *that,* I need to... Do the whole thing above, where I'm making Tcl_Objs ALL THE TIME.
int
SurfTcl_RegisterJsFn(const char *name, int fnIdx)
{
    int isNew;
    Tcl_HashEntry *e = Tcl_CreateHashEntry(&surftclJsRegistry, name, &isNew);
    Tcl_SetHashValue(e, (void *)(intptr_t) fnIdx);
    return isNew;
}

int
SurfTcl_RevokeJsFn(const char *name)
{
    Tcl_HashEntry *e = Tcl_FindHashEntry(&surftclJsRegistry, name);
    if (e == NULL) return 0;
    Tcl_DeleteHashEntry(e);
    return 1;
}


static int
surftcl_JsCallCmd(ClientData clientData, Tcl_Interp *interp,
          int objc, Tcl_Obj *const objv[])
{
    if (objc < 2) {
        Tcl_WrongNumArgs(interp, 1, objv, "name ?arg ...?");
        return TCL_ERROR;
    }

    // DEFER(js load testing) A hash lookup per JS call is a potential bottleneck.
    const char *name = Tcl_GetString(objv[1]);
    Tcl_HashEntry *e = Tcl_FindHashEntry(&surftclJsRegistry, name);
    if (e == NULL) {
        Tcl_SetObjResult(interp, Tcl_ObjPrintf(
            "no such JS function: \"%s\"", name));
        Tcl_SetErrorCode(interp, "SURFTCL", "JS", "NOTFOUND", (char *)NULL);
        return TCL_ERROR;
    }

    int argc = objc - 2;
    const char **argv = NULL;
    if (argc > 0) {
        argv = (const char **) Tcl_Alloc(argc * sizeof(char *));
        for (int i = 0; i < argc; i++) {
            argv[i] = Tcl_GetString(objv[i + 2]);
        }
    }

    surftcl_JsResetResult();
    SurfTclJsFn fn = (SurfTclJsFn)(intptr_t) Tcl_GetHashValue(e);
    int rc = fn(argc, argv);

    if (argv != NULL) Tcl_Free((void *) argv);

    if (surftclJsResultValue != NULL) {
        Tcl_SetObjResult(interp, surftclJsResultValue);
    } else {
        Tcl_ResetResult(interp);
    }
    if (rc != TCL_OK && surftclJsResultErrorCode != NULL) {
        Tcl_SetObjErrorCode(interp, surftclJsResultErrorCode);
    }
    return rc;
}

static int
surftcl_JsCallCmd2(ClientData clientData, Tcl_Interp *interp,
          int objc, Tcl_Obj *const objv[])
{
    // TODO(dther) alternative implementation: we let the JS side store the function registry.
    if (objc < 2) {
        Tcl_WrongNumArgs(interp, 1, objv, "name ?arg ...?");
        return TCL_ERROR;
    }

	/* we use this to convert Tcl's internal encoding into UTF8 */
	Tcl_Encoding utf8Enc = Tcl_GetEncoding(interp, "utf8");
	// TODO(dther) the above should go in SurfTcl_Init, really
	Tcl_DString ds;

    int argc = objc - 2;
    const char **argv = NULL;
    if (argc > 0) {
        argv = (const char **) Tcl_Alloc(argc * sizeof(char *));
        for (int i = 0; i < argc; i++) {
			// WE NEED TO ALLOCATE ONE FOR EVERY ARG??!?!?!?!?!?!?
			// FIXME(dther) okay: how the HELL do I do this?????
			/*
			Tcl_DStringInit(&ds);
            argv[i] = Tcl_UtfToExternalDString(utf8Enc, Tcl_GetString(objv[i + 2]),
			  Tcl_GetCharLength(objv[i + 2]), &ds);
			Tcl_DStringFree(&ds);
			*/
            argv[i] = Tcl_GetString(objv[i + 2]);
        }
    }

    char *name = Tcl_UtfToExternalDString(utf8Enc,
	  Tcl_GetString(objv[1]), Tcl_GetCharLength(objv[1]), &ds);
    char *result = NULL;
	int resultLen = 0;
    Tcl_Obj *error = NULL;
    int rc = EM_ASM_INT({
        // TODO(dther) thrown errors at this level should be a TclPanic
        const name = Module.UTF8ToString($0);
        const argc = $1;
        const argvPtr = $2;
        const resultPtr = $3;
		const resultLen = $4
        const errorPtr = $5;

        let args = new Array(argc);
        for (var i = 0; i < argc; i++) {
            args[i] = Module.UTF8ToString(Module.getValue(argvPtr + i * 4, 'i32'));
        }

        // TODO(dther) _call probably could be unpacked here
        let result = Module.SurfTcl.BridgedJSFunction.get(name)._call(Module.SurfTcl, ...args);
        if (result.value.length != 0) {
            // JLSKJFLKJ you need to MALLOC FROM INSIDE JS because it's a WHOLE THING.
            const len = lengthBytesUTF8(result.value);
            const buf = _malloc(len+1);
            stringToUTF8(s, buf, len+1);
            // okay, NOW, the buffer gets handed off to resultPtr...
            HEAPU32[resultPtr >>> 2] = buf;
            HEAPU32[resultLenPtr >>> 2] = len;
        }

		// FIXME(dther) do all that for error stuff, too
        return result.code
    }, name, argc, argv, &result, &resultLen, &error);
	Tcl_DStringFree(&ds);

    if (argv != NULL) Tcl_Free((void *) argv);

    if (result != NULL) {
        // convert it to Tcl's internal representation...
		Tcl_DStringInit(&ds);
		Tcl_ExternalToUtfDString(utf8Enc, result, resultLen, &ds);
		Tcl_SetObjResult(interp, Tcl_DStringToObj(&ds));
		free(result);
		Tcl_DStringFree(&ds);
    } else {
        Tcl_ResetResult(interp);
    }
    if (rc != TCL_OK && surftclJsResultErrorCode != NULL) {
        Tcl_SetObjErrorCode(interp, surftclJsResultErrorCode);
    }
    return rc;
}

static int
surftcl_JsNamesCmd(ClientData clientData, Tcl_Interp *interp,
           int objc, Tcl_Obj *const objv[])
{
    if (objc != 1) {
        Tcl_WrongNumArgs(interp, 1, objv, NULL);
        return TCL_ERROR;
    }
    Tcl_Obj *result = Tcl_NewListObj(0, NULL);
    Tcl_HashSearch search;
    for (Tcl_HashEntry *e = Tcl_FirstHashEntry(&surftclJsRegistry, &search);
         e != NULL;
         e = Tcl_NextHashEntry(&search)) {
        Tcl_ListObjAppendElement(NULL, result,
            Tcl_NewStringObj((const char *) Tcl_GetHashKey(&surftclJsRegistry, e), -1));
    }
    Tcl_SetObjResult(interp, result);
    return TCL_OK;
}

/* ::surftcl::js::revoke NAME — remove an entry from the JS registry.
 *
 * Tcl can revoke but not register: revoke is voluntarily declining a
 * privilege the host granted, register would be expanding privilege.
 * A polite guest can do the former, never the latter. This is the
 * Tcl-side seal — bootstrap requires what it wants, then revokes
 * `eval` (and anything else broad) before user input lands.
 */
static int
surftcl_JsRevokeCmd(ClientData clientData, Tcl_Interp *interp,
            int objc, Tcl_Obj *const objv[])
{
    if (objc != 2) {
        Tcl_WrongNumArgs(interp, 1, objv, "name");
        return TCL_ERROR;
    }
    const char *name = Tcl_GetString(objv[1]);
    int removed = EM_ASM_INT({
        return Module.SurfTcl.js.revoke(Module.UTF8ToString($0));
    }, name);
    Tcl_SetObjResult(interp, Tcl_NewIntObj(removed));
    return TCL_OK;
}

int
SurfTcl_Init(Tcl_Interp *interp)
{
    if (!surftclJsRegistryInited) {
        Tcl_InitHashTable(&surftclJsRegistry, TCL_STRING_KEYS);
        surftclJsRegistryInited = 1;
    }

    Tcl_CreateNamespace(interp, "::surftcl",     NULL, NULL);
    Tcl_CreateNamespace(interp, "::surftcl::js", NULL, NULL);

    Tcl_CreateObjCommand(interp, "::surftcl::js::call",   surftcl_JsCallCmd,   NULL, NULL);
    Tcl_CreateObjCommand(interp, "::surftcl::js::names",  surftcl_JsNamesCmd,  NULL, NULL);
    Tcl_CreateObjCommand(interp, "::surftcl::js::revoke", surftcl_JsRevokeCmd, NULL, NULL);

    SurfTcl_ChanInit(interp);

    Tcl_PkgProvide(interp, "surftcl", SURFTCL_VERSION);
    return Tcl_EvalFile(interp, "//zipfs:/lib/surftcl/init.tcl");
}


/*
 * Tcl 9 turned Tcl_Eval and Tcl_GetStringResult into header macros (the
 * former expands to Tcl_EvalEx, the latter to Tcl_GetString of the obj
 * result). The surftcl JS bridge cwraps these instead.
 *
 * SurfTcl_Eval is a thin wrapper — no re-entrancy fence. JS and Tcl share one
 * thread and cooperate on one event loop, so a JS callback invoked mid-Tcl
 * (via ::surftcl::js::call) may call straight back into SurfTcl_Eval. That is
 * fine: Tcl re-enters itself constantly — command substitution, `eval`,
 * `fileevent` callbacks — and is built for it. We deliberately do NOT
 * save/restore interpreter state around a nested call: a JS-side failure
 * that propagates should leave its errorInfo/errorCode intact, so the Tcl
 * side can `catch` it or let it bubble to the failure surface. Silent
 * isolation — papering over a nested error to keep frames "clean" — is the
 * one thing we reject. Runaway self-recursion is caught by Tcl's own
 * nesting limit ("too many nested evaluations (infinite loop?)"), a clean
 * Tcl error rather than a wasm stack overflow; we don't need our own wall.
 */
int
SurfTcl_Eval(Tcl_Interp *interp, const char *script)
{
    return Tcl_EvalEx(interp, script, -1, 0);
}

/*
 * SurfTcl_EvalObjEx parses and executes a single Tcl_Obj of any length as a Tcl script.
 * This is intended to replace SurfTcl_Eval, which pushes a string onto the stack.
 * Emscripten truncates this silently, making it impossible to load a big string.
 *
 * TODO(dther) untested
 */
int
SurfTcl_EvalObj(Tcl_Interp *interp, Tcl_Obj *script)
{
    return Tcl_EvalObjEx(interp, script, 0);
}

/*
 * SurfTcl_EvalObjv executes one or more Tcl_Objs as a single fully parsed command.
 * It exists so that we don't need to push strings onto the stack,
 * which Emscripten truncates silently.
 *
 * TODO(dther) untested
 */
int
SurfTcl_EvalObjv(Tcl_Interp *interp, Tcl_Size objc, Tcl_Obj **objv)
{
    return Tcl_EvalObjv(interp, objc, objv, 0);
}

/*
 * SurfTcl_GetReturnOptions is how the JS side acquires error information,
 * together with SurfTcl_GetErrorInfo and SurfTcl_GetErrorCode.
 * SurfTcl_GetReturnOptions must correspond with a SurfTcl_ReleaseReturnOptions.
 */
Tcl_Obj *
SurfTcl_GetReturnOptions(Tcl_Interp *interp, int rc)
{
    return Tcl_GetReturnOptions(interp, rc);
}

const char *
SurfTcl_GetErrorInfo(Tcl_Obj *opts)
{
    Tcl_Obj *key = Tcl_NewStringObj("-errorinfo", -1);
    Tcl_Obj *trace;
    Tcl_IncrRefCount(key);
    Tcl_DictObjGet(NULL, opts, key, &trace);
    Tcl_DecrRefCount(key);
    return Tcl_GetString(trace);
}

const char *
SurfTcl_GetErrorCode(Tcl_Obj *opts)
{
    Tcl_Obj *key = Tcl_NewStringObj("-errorcode", -1);
    Tcl_Obj *code;
    Tcl_IncrRefCount(key);
    Tcl_DictObjGet(NULL, opts, key, &code);
    Tcl_DecrRefCount(key);
    return Tcl_GetString(code);
}

void
SurfTcl_ReleaseReturnOptions(Tcl_Obj *opts)
{
    Tcl_DecrRefCount(opts);
}

/*
 * SurfTcl_GetStringResult is used internally when returning a Tcl result
 * as a JS String.
 */
const char *
SurfTcl_GetStringResult(Tcl_Interp *interp)
{
    return Tcl_GetString(Tcl_GetObjResult(interp));
}

/*
 * A JS-callable funnel into Tcl_Panic, so host-side fatal errors take the
 * same path as interpreter panics (and the panic surface stays testable
 * from the harness). Does not return.
 */
void
SurfTcl_Panic(const char *msg)
{
    Tcl_Panic("%s", msg);
}
