// SurfTcl module entry point
// Performs the necessary runtime initialization for SurfTcl,
// exporting the "SurfTcl" object by default, which contains
// SurfTcl's public JS API.

import createSurfTcl from "./surftcl.mjs"

// The Module object configures Emscripten glue code,
// and will be further populated at runtime.
//
// See the following docs for more info:
//   https://emscripten.org/docs/api_reference/module.html
export const Module = {
  noInitialRun: false,
  noExitSurfTcl: true,
};

// SurfTcl contains all of our runtime-accessible parameters and functions.
// this gets populated with functions by Module['postRun'].
export let SurfTcl = null;

export class TclException extends Error {
  // TclException: All interpreter thrown exceptions are this class.
  static BRAND = Symbol.for("surftcl.exception");

  constructor (errorCode, errorMessage, errorInfo, options = {}) {
    let message = `SurfTcl.TclException: ${errorCode}\n${errorInfo || errorMessage}`
    super(message, options);

    // for catchers expecting a Tcl error
    this[TclException.BRAND] = true;
    this.errorCode = errorCode; // Tcl list of error codes, e.g., {POSIX NOENT}
    this.errorMessage = errorMessage;  // immediate message from the interp
    this.errorInfo = errorInfo || errorMessage;  // full ::errorInfo trace
  };

  static [Symbol.hasInstance](x) {
    return x != null && x[TclException.BRAND] === true;
  }
};

export class TclPanic extends Error {
  /* A Tcl_Panic surfacing in JS. The C panic proc (SurfTclPanicProc in
   * opt/surftclAppInit.c) formats the message, reports it through
   * SurfTcl.onError, then constructs and throws one of these via
   * Module.TclPanic — the throw unwinds straight through the wasm frames,
   * so the interpreter's C stack is abandoned mid-flight. A TclPanic is
   * therefore unrecoverable: catch it to report, not to resume. Reloading
   * the page is the recovery path.
   */
  static BRAND = Symbol.for("surftcl.panic");

  constructor (msg, options = {}) {
    super(`!! SurfTcl PANIC !! ${msg}`, options);
    this[TclPanic.BRAND] = true;
  }

  static [Symbol.hasInstance](x) {
    return x != null && x[TclPanic.BRAND] === true;
  }
};

// On Module (not just exported) so the C panic proc can reach the class
// from EM_ASM — assigned before createSurfTcl runs, so even a panic during
// main() itself surfaces as a TclPanic rather than a bare Error.
Module.TclPanic = TclPanic;

// I/O ------------------------------------------------------------------------

// Tcl's stdin is NOT the Emscripten fd-0 device: the C side installs a
// surftcl channel as stdin before anything acquires fd 0 (see
// SurfTcl_InstallStdChannel in opt/surftclChan.c), which is what makes
// `chan eof stdin` honest and `chan event readable stdin` real.
// SurfTcl.stdin is that channel's attach surface — write(text)/close().
// stdout/stderr stay on Emscripten devices below: write-only streams
// don't suffer the device layer's EOF/EAGAIN conflation.

const Decoder = new TextDecoder();
const Encoder = new TextEncoder();

// I/O sinks. Page can override through `SurfTcl.stdin = (text) => {...}`.
// Output is delivered to FS.init per byte (or null for flush). We
// accumulate per stream until a newline or flush, then hand a decoded
// string to the sink.

// DEFER(improved channels) Folding these into the SurfTclChanRegistry
// as channels that can be reconfigured/freshly instantiated whenever they're needed
// would provide a unified API for dealing with text streams. That's a big deal for
// Tcl, the Everything is a String language.
const stdout = {
  buffer: [],
  flush() {
    if (this.buffer.length === 0) return;
    // FIXME(dther) is this seriously the right way to do it? **AND WHY DOESN'T IT EMIT AN ERROR BY DEFAULT??!**
    let text = Decoder.decode(new Uint8Array(this.buffer));
    this.buffer.length = 0;
    this.sink(text);
  },
  _write_callback(byte) {
    if (byte === null) this.flush();
    this.buffer.push(byte);
    // TODO(dther) we shouldn't assume line buffering
    if (byte == 10 /* \n */) this.flush();
  },
  sink: (text) => console.log('SurfTcl stdout: ' + text),
};

const stderr = {
  buffer: [],
  flush() {
    if (this.buffer.length === 0) return;
    let text = Decoder.decode(new Uint8Array(this.buffer));
    this.buffer.length = 0;
    this.sink(text);
  },
  _write_callback(byte) {
    if (byte === null) this.flush();
    this.buffer.push(byte);
    // TODO(dther) we shouldn't assume line buffering
    if (byte == 10 /* \n */) this.flush();
  },
  sink: (text) => console.log('SurfTcl stderr: ' + text),
};

// FS.init must be wired in preRun so /dev/stdout and /dev/stderr are
// devices backed by callbacks before main() runs and Tcl opens them. The
// fd-0 device is a stub reporting immediate EOF — Tcl's stdin is the
// surftcl channel and never reads fd 0; anything else that does (a script
// closing stdin makes Tcl lazily re-acquire the device) gets a truthful
// end-of-stream instead of a hang.
Module['preRun'] = function () {
  Module.FS.init(
    // DEFER(friendlier stdin) possible improvement: put a basic compatibility shim here?
    // C code compiled under Emscripten still *expects* fd 0 to be stdin,
    // because Emscripten misreports its system as GNU/Linux for compatibility
    // with tooling that expects a real POSIX environment.
    // I don't like that it does that, but the ecosystem is how it is.
    // Rolling our own channel to replace stdin adds friction.
    // A sensible compromise might be adding a shim and signposting it.
    // ... *That being said,* the Emscripten stdio callbacks are already awkward to work with
    // and as far as my reading comprehension takes me, partially undocumented.

    // I need to get this in the hands of developers who aren't me...
    () => null,
    // bind is necessary because of how the "this" keyword works
    stdout._write_callback.bind(stdout),
    stderr._write_callback.bind(stderr)
  );
};

// TODO(dther) change this to "class BridgedJsFunction",
//  the class of all JS functions the Tcl side has named,
//  has a name for, with the registry stored and accessed using static methods.
// TODO(dther) ... And for that matter, perhaps it's a bad idea to have the Tcl side hold onto the
//  registry, right? It means juggling memory for a construct that's dependent on resources only the JS side can manage.
export const JsFunctionRegistry = {
  /* SurfTcl.JsFunctionRegistry manages the capability to execute JS from within
   * the Tcl interpreter.
   *
   * The host (page) grants JS functions to the inner Tcl interp by name. Tcl
   * calls them via `::surftcl::js::call NAME ARG_LIST`; the list elements arrive
   * on the JS side as a single array argument of strings. The Tcl bridge is
   * type-blind — all marshalling and any application-level type checking is
   * up to the JS function. See opt/wacl.c for the C-side protocol.
   *
   * The host may revoke any granted function. This is the lever for the
   * bootstrap-then-seal pattern: page registers `eval` (and whatever else it
   * wants), Tcl bootstrap runs, page revokes `eval` before any untrusted
   * script gets to evaluate. SurfTcl is a polite guest — what it can do is
   * exactly what the host gave it, and only for as long as the host allows.
   *
   * Return-value protocol (the JS function's actual return):
   *
   *   TclResult object   -> Sets return options directly. See the TclResult object.
   *                         Throws its own Errors on use.
   *   undefined, null    -> Tcl result is "", code is TCL_OK
   *   any other value    -> Tcl result is String(value), code is TCL_OK,
   *                         unless value fails to be converted to a String,
   *                         in which case, TCL_ERROR with code
   *                         `SURFTCL JS BADTYPE ${Object.prototype.toString.call(value)}`.
   *   thrown Error/Primitive -> TCL_ERROR with a result based on String(e),
   *                          and error code is set to
   *                          `SURFTCL JS THREW ${e.name ?? Object.prototype.toString.call(e)}`
   *
   * Anything richer than a string (objects, arrays of non-strings) is up to
   * the caller to serialize — JSON is the obvious default and is in the
   * ecosystem already. The bridge moves strings.
   */
  // TODO(dther) JSON blobs should be returnable. I'm moving the code for that here, anyway.

  // DEFER(interpreter semantics) In keeping with Tcl's philosophy of "interpreters share nothing by default,"
  // the JS function registry should be per-interpreter, right? I think so, at least.

  _functions: new Map(),

  register(name, fn) {
    if (typeof name !== 'string')   throw new TypeError('register: name must be a string');
    if (typeof fn   !== 'function') throw new TypeError('register: fn must be a function');
    if (this._functions.get(name) !== undefined) {
      this._revokeJsFn(name);
      Module.removeFunction(this._functions.get(name));
      this._functions.delete(name);
    }

    let fnPtr = Module.addFunction((argc, argvPtr) => this.call(fn, argc, argvPtr), 'iii');
    this._functions.set(name, fnPtr);
    SurfTcl._registerJsFn(name, fnPtr);
  },

  revoke(name) {
    // Revokes a function. Returns 1 if the function was on our side of the registry,
    // 0 otherwise. It's a number because the WASM side calls this function, too.
    SurfTcl._revokeJsFn(name);
    if (this._functions.get(name) !== undefined) {
      Module.removeFunction(this._functions.get(name));
      this._functions.delete(name);
      return 1;
    }
    return 0;
  },

  names() {
    return this._functions.keys();
  },

  call(fn, argc, argvPtr) {
    /* wraps values returned by functions so that they are readable in Tcl */

    // argvPtr points at a contiguous array of i32 C-string pointers in
    // wasm linear memory. Dereference each and decode as UTF-8.
    let args = new Array(argc);
    for (var i = 0; i < argc; i++) {
      let strPtr = Module.getValue(argvPtr + i * 4, 'i32');
      args[i] = Module.UTF8ToString(strPtr);
    }

    let ret;
    try {
      ret = fn(args);
    } catch (e) {
      // DEFER(nested Tcl-Js errors) a special case for handling a TclException that preserves errorInfo
      // would allow for arbitrarily re-entrant calls to return the entire call stack.
      if (e instanceof TclResult) {
        // thrown TclResults should be caught and used, I think.
        // They signal, "I want this result to be returned immediately."
        // They probably shouldn't be used to return regular results,
        // but they make sense for TCL_ERROR and TCL_BREAK.
        ret = e;
      } else {
        let msg;
        try { msg = `SurfTcl JS call threw ${String(e)}` }
        catch {
          msg = `SurfTcl JS call threw a non-serialisable ${Object.prototype.toString.call(e)}`
        }

        // DEFER(errorInfo support) Errors may have the propery ".stack", which provides
        // a stack trace. The format is unspecified, but in general, can be converted into
        // a helpful string. It is probably a good idea to append it to errorInfo.
        ret = TclResult.error(msg, {
          errorCode: ['SURFTCL', 'JS', 'THREW', e.name ?? Object.prototype.toString.call(e)]
        });
      }
    }

    try {
      if (!(ret instanceof TclResult)) ret = TclResult.ok(ret);
    } catch {
      ret = TclResult.error("SurfTcl JS call returned non-serializable ${Object.prototype.toString.call(ret)}", {
        errorCode: ['SURFTCL', 'JS', 'BADTYPE', Object.prototype.toString.call(ret)]
      });
    }

    // FIXME(dther) gghghHGHGHGHGHG EMSCRIPTEN DOESN'T ACTUALLY LET YOU PASS STRINGS. Strings that cause a stack overflow are silently truncated.
    //   It's quite reasonable someone will pass, say, a big ol' fancy HTML document that's 65K large to Tcl, and guess what? SILENT FAILURE.
    //   i need to malloc a buffer to load UTF8 strings into somewhere...
    SurfTcl._setJsResult(ret.value);
    if (ret.options.errorCode) {
      for (let i = 0; i < ret.options.errorCode.length; i++) {
        SurfTcl._appendJsErrorCode(ret.options.errorCode[i]);
      }
    }

    // DEFER(errorInfo support) how __should__ we support errorInfo? Append-only? I think append-only.
    // See Tcl_AddErrorInfo.
    return ret.code;
  },
}

export class BridgedJSFunction {
  /* a BridgedJSFunction is a JS function that can be called from Tcl code directly through
   * `surftcl::js::call <handle> ...`.
   * Handles must be a universally unique and human-readable string for each BridgedJSFunction,
   * so it is *recommended* that they should be named using reverse domain name.
   * UUIDs would also work, provided they're synchronised with the Tcl-side initialisation.
   *
   * The function provided __must__ be of the signature `fn(interp, ...)`,
   * where `interp` will be a SurfTcl.Interp object that can be used to access the SurfTcl runtime.
   * See the call() method for details.
   */
  // TODO(dther) write docs about this.
  interps = [];
  handle;
  fn;
  length;
  maxLength = Infinity;

  constructor(handle, fn, options = {}) {
    if (typeof handle !== 'string' || BridgedJSFunction.get(handle))
        throw new TypeError('SurfTcl.BridgedJSFunction: handle must be a universally unique human readable string.\
HINT: use something like, "com.your-domain-name.surftcl.your-function-name"');
    if (typeof fn !== 'function')
        throw new TypeError('SurfTcl.BridgedJSFunction: fn must be a JS function');

    // FIXME(dther) the below requires pulling in JSPI to work, which is a major feature
    if (fn.then === 'function')
        throw new TypeError("SurfTcl.BridgedJSFunction: can't bridge async functions");

    this.handle = handle;
    this.fn = fn;
    this.interps = options.interps ?? [ SurfTcl ];

    this.length = options.length ?? fn.length;
    this.maxLength = options.maxLength ?? Infinity;

    BridgedJSFunction.register(this.handle, this);
  };

  _call(surftcl, ...args) {
    /* WARNING: __You probably don't want to call this directly.__ */
    //let surftcl = Interp.get(surftcl); // TODO(dther) for when multiple SurfTcl.Interps are supported
    //let surftcl = SurfTcl;
    if (!this.surftcls.includes(surftcl))
      return TclResult.error("SurfTcl.BridgedJSFunction: no such function ${this.handle}");
    if (args.length < this.length || args.length > this.maxLength)
      return TclResult.error("SurfTcl.BridgedJSFunction: wrong # args");
    // FIXME(dther) It has been too long since I messed with this code, I am definitely doing this wrong.

    // TODO(dther) See the code from JsFunctionRegistry- we want to *catch* thrown TclResults, and return them as TclResults.
    return fn(surftcl, ...args);
  }

  /* Registry of all bridged functions */
  _functions = new Map();
  static get(handle) { return this._functions.get(handle) };
  static set(handle, entry) { return this._functions.set(handle, entry) };
  static register(entry) { return this._functions.set(entry.handle, entry) };

  static __call(caller, handle, argc, argv) {
    /* WARNING: __Do not call this from JS.__ This is for Wasm use only. */

    // FIXME(dther) wouldn't this make more sense to define in the C side?
    // Like, not as a callable thing, even. As JS that's executed as EM_JS.
    // EM_JS("SurfTclCallBridgedJSFunction", ...); or something like that
    // Acquire BridgedJSFunction via `let func = Module.SurfTcl.BridgedJSFunction.get(handle)`.
    // And the caller via `let interp = Module.SurfTcl.Interp.get(interpPtr)`.
    // ... Then, `func.call(interp, ...args)`, assembling args over there.
    let func = this.get(handle);
    if (!func || !(func.interps.includes(Interp.get(caller))))
      return TclResult.error('SurfTcl.BridgedJSFunction: no such function "${handle}"');
    return func._call(argc, argv);
  };
};

class JsStringTclObj {
  /*
   * JsStringTclObj is an opaque datatype that represents an arbitrary length immutable string.
   * Tcl takes ownership of this TclObj, and the JS side is expected to "release" it through
   * the .release() method once the Tcl side has received it.
   *
   * __This invalid as soon as the Tcl interpreter reads from it.__
   * Do not use this as a persistent view into the WASM heap.
   */
  ptr;
  length;

  constructor (str) {
    this.length = JsStringTclObj.tclUtfLength(str);
    this.ptr = SurfTcl._initJsStringObj(this.length);
    if (this.ptr == 0) throw new Error(`SurfTcl.JsStringTclObj: Not enough memory to pass a string of length ${this.length}.`);

    const heap = Module.HEAPU8;
    let rep = SurfTcl._getJsStringObjRep(this.ptr);
    if (str.includes('\0')) {
      // TODO(dther) this code path is untested
      let off = rep;
      str.split('\0').forEach((part, i) => {
        if (i) { heap[off++] = 0xC0; heap[off++] = 0x80; }
        off += Encoder.encodeInto(part, heap.subarray(off, rep + this.length)).written;
      });
    } else {
      Encoder.encodeInto(str, heap.subarray(rep, rep + this.length));
    }
    heap.set('\0', rep + this.length); // null terminator is necessary
  };

  _dump() {
    // debug command for dumping the contents to console
    let rep = SurfTcl._getJsStringObjRep(this.ptr);
    return Module.HEAPU8.slice(rep, rep+this.length);
  };

  _print() {
    // debug command for checking if a string got over to the Tcl side correctly.
    // TODO this doesn't properly decode NULs, but that's fine for now.
    console.log(Decoder.decode(this._dump()))
  }

  release() {
    SurfTcl._releaseJsStringObj(this.ptr);
    // This object is now invalid.
    this.ptr = null;
    this.length = -1;
  };

  static tclUtfLength(s) {
    // Tcl UTF8 replaces NULs with the bytes C0 80.
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 0)         n += 2;               // Tcl's C0 80
      else if (c < 0x80)   n += 1;
      else if (c < 0x800)  n += 2;
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xDC00 && d <= 0xDFFF) { n += 4; i++; }  // surrogate pair
        else n += 3;                                       // lone high → U+FFFD
      }
      else n += 3;          // rest of BMP, or lone low surrogate → U+FFFD
    }
    return n;
  };
}

// The JS side of the surftcl channel (C core in opt/surftclChan.c),
// exposed as SurfTcl.chan. Tcl opens channels (`surftcl::chan open NAME`);
// the page attaches by name to exchange bytes with them. A channel is
// inert until attached: Tcl-side writes are dropped, and the input queue
// only ever holds what the page chose to write — which is why, unlike the
// function registry, channels need no host grant.
//
//   const ch = interp.chan.attach("events");
//   ch.onData = (bytes) => ...;      // Uint8Array, Tcl -> JS
//   ch.write("payload");             // string (UTF-8) or Uint8Array
//   ch.close();                      // Tcl reader sees EOF after draining
//
// Bytes cross as pointer+length, so the path is byte-clean including NUL.
// close() ends the JS->Tcl direction only; Tcl-side writes still deliver
// to onData until the Tcl side closes the channel.
const SurfTclChanRegistry = {
  _handles: new Map(),

  attach(name) {
    if (typeof name !== 'string') throw new TypeError('attach: name must be a string');
    const attached = this._handles.get(name);
    if (attached) return attached.surface;
    if (!SurfTcl._chanExists(name)) throw new Error('no such channel: ' + name);

    const entry = { onData: null, dead: false, surface: null };
    entry.surface = {
      get onData() { return entry.onData; },
      set onData(fn) { entry.onData = fn; },

      write(data) {
        if (entry.dead) throw new Error('channel closed: ' + name);
        const bytes = typeof data === 'string' ? Encoder.encode(data) : data;
        if (!(bytes instanceof Uint8Array)) {
          throw new TypeError('write: expected a string or Uint8Array');
        }
        const ptr = Module._malloc(bytes.length || 1);
        Module.HEAPU8.set(bytes, ptr);
        const rc = SurfTcl._chanWrite(name, ptr, bytes.length);
        Module._free(ptr);
        if (rc < 0) throw new Error('channel closed: ' + name);
        return rc;
      },

      close() {
        if (entry.dead) throw new Error('channel closed: ' + name);
        SurfTcl._chanCloseFromJs(name);
      },
    };
    this._handles.set(name, entry);
    return entry.surface;
  },

  names() {
    const joined = SurfTcl._chanNames();
    return joined === '' ? [] : joined.split(' ');
  },

  // Called from the wasm side (EM_ASM in opt/surftclChan.c). _deliver must
  // not throw back into the C output proc, so callback failures route
  // through the failure surface instead.
  _deliver(name, ptr, len) {
    const entry = this._handles.get(name);
    if (!entry || !entry.onData) return;
    const bytes = Module.HEAPU8.slice(ptr, ptr + len);
    try { entry.onData(bytes); }
    catch (e) { SurfTcl.onError('chan ' + name, e); }
  },

  _closed(name) {
    const entry = this._handles.get(name);
    if (entry) {
      entry.dead = true;
      this._handles.delete(name);
    }
  },
};

export class TclResult {
  /* TclResult can be used to wrap the returned value of a JS function
   * for finer control over the state of the Tcl interpreter.
   * See the "return" Tcl manual page for more information.
   *
   * "code" must be a numeric Tcl return code, or one of the following strings:
   *   "ok"|"error"|"return"|"break"|"continue"
   *   These have the same meaning as in the Tcl manpage for the "return" command,
   *   and will be normalized as an integer.
   *   You don't need to specify a code if you use one of the `TclResult.ok(...)`
   *   convenience functions.
   *
   * "value" will be converted into a string if it is not already, in one of two ways:
   *   undefined/null  -> ""
   *   everything else -> String(value). Failure will result in a TypeError.
   *  NOTE: Objects and arrays of non-strings will not serialize into JSON by default!
   *  If this is desired, it must be done by the caller.
   *
   * "options" may have the following optional parameters:
   *   errorCode: an Array of strings representing a Tcl error code as described
   *     in the Tcl manual pages for "throw" and "return".
   *     If errorCode is undefined/null and this.code is "error" or 1 (TCL_ERROR),
   *     the errorCode will be ['NONE']. This mirrors Tcl's `error` command.
   *
   */
  static BRAND = Symbol.for("surftcl.result");
  static CODES = {
    /* Directly map to Tcl constants */
    ok: 0,      /* TCL_OK */
    error: 1,   /* TCL_ERROR */
    return: 2,  /* TCL_RETURN */
    break: 3,   /* TCL_BREAK */
    continue: 4 /* TCL_CONTINUE */
  };

  constructor (code, value, options = {}) {
    try {
      this.value = (value === null || value === undefined) ? "" : String(value);
    } catch (e) {
      throw new TypeError('SurfTcl.TclResult could not serialize a value', { cause: e });
    }
    this.code = TclResult.getReturnCode(code); /* normalize return code, may throw */

    this.options = options;
    this.options.errorCode ??= ['NONE'];
    this[TclResult.BRAND] = true;
  };

  static getReturnCode(code) {
    if (typeof code === "number") {
      if (Number.isInteger(code) && code >= 0) return code;
      throw new TypeError(`SurfTcl.TclResult: code must be a positive integer, got: ${code}`);
    }
    if (code in TclResult.CODES) return TclResult.CODES[code];
    throw new TypeError(`SurfTcl.TclResult: unknown return code: ${code}`);
  }

  static ok(value, options)       { return new TclResult("ok",       value, options); };
  static error(value, options)    { return new TclResult("error",    value, options); };
  static return(value, options)   { return new TclResult("return",   value, options); };
  static break(value, options)    { return new TclResult("break",    value, options); };
  static continue(value, options) { return new TclResult("continue", value, options); };

  static [Symbol.hasInstance](x) {
    return x != null && x[TclResult.BRAND] === true;
  }
}

// JSON PARSING ------
//
// Tcl-accessible JSON parsing. This is the primary expected way to hand off data.
// rl_json is the interface I'm copying. No notes. Future versions will be more like it.

// TODO(dther) json really shouldn't re-parse on every call.
//   Some kind of JS-side table of every JSON blob would work,
//   but then I'd need to write a garbage collector.
//   A custom Tcl_ObjType would handle caches properly for free and it's what rl_json does.
const InterpJSONParser = {
  grant() {
    // TODO(dther) This is __really__ clunky. I should write a better interface for this.
    JsFunctionRegistry.register("surftcl_json_get", this.get);
    JsFunctionRegistry.register("surftcl_json_extract", this.extract);
    JsFunctionRegistry.register("surftcl_json_exists", this.exists);

    // FIXME(dther) the rest of the initialisation has to be on the Tcl side.
    // Currently, this is by a package, but I want it to be by an init file.
  },

  get(args) {
    var blob = args[0];
    var path = args.slice(1);
    var cur;
    try { cur = JSON.parse(blob); }
    catch (e) {
      return TclResult.error("json::get: " + e.message, { errorCode: ["JSON", "PARSE"] });
    }
    for (var i = 0; i < path.length; i++) {
      if (cur === null || typeof cur !== "object" || !(path[i] in cur)) {
        return TclResult.error("json::get: no such path: " + JSON.stringify(path.slice(0, i + 1)),
            { errorCode: ["JSON", "BAD_PATH"] });
      }
      cur = cur[path[i]];
    }
    if (cur === null) return "";
    if (typeof cur === "object") return JSON.stringify(cur);
    return String(cur);
  },

  extract(args) {
    var blob = args[0];
    var path = args.slice(1);
    var cur;
    try { cur = JSON.parse(blob); }
    catch (e) {
      return TclResult.error("json::extract: " + e.message, { errorCode: ["JSON", "PARSE"] });
    }
    for (var i = 0; i < path.length; i++) {
      if (cur === null || typeof cur !== "object" || !(path[i] in cur)) {
        return TclResult.error("json::extract: no such path: " + JSON.stringify(path.slice(0, i + 1)),
            { errorCode: ["JSON", "BAD_PATH"] });
      }
      cur = cur[path[i]];
    }
    return JSON.stringify(cur);
  },

  exists(args) {
    var blob = args[0];
    var path = args.slice(1);
    var cur;
    try { cur = JSON.parse(blob); }
    catch (e) {
       return TclResult.error("json::exists: " + e.message,
           { errorCode: ["JSON", "PARSE"] });
    }
    for (var i = 0; i < path.length; i++) {
      if (cur === null || typeof cur !== "object") return "0";
      if (!(path[i] in cur)) return "0";
      cur = cur[path[i]];
    }
    return "1";
  },
}

// -------------------------------------------------------------------------

Module['postRun'] = () => {
  SurfTcl = {
    Module: Module,
    BridgedJSFunction: BridgedJSFunction,
    _getStringResult: Module.cwrap('SurfTcl_GetStringResult', 'string', ['number']),
    _getInterp:       Module.cwrap('SurfTcl_GetInterp',       'number', []),
    _eval:            Module.cwrap('SurfTcl_Eval',            'number', ['number', 'string']),
    _evalObj:         Module.cwrap('SurfTcl_EvalObj',         'number', ['number', 'number']),

    stdout: stdout,
    stderr: stderr,

    Eval: (script) => {
      // TODO(dther) write a test harness for very long args.
      //     right now I'm just typing really long commands in the pseudoterminal.
      let interp = SurfTcl._getInterp();

      let objs = [];
      let retopts = null;
      try {
        let scriptObj = new JsStringTclObj(script);
        objs.push(scriptObj);
        let rc = SurfTcl._evalObj(interp, scriptObj.ptr);
        let result = SurfTcl._getStringResult(interp);
        if (rc !== 0) {
          retopts = SurfTcl._getReturnOptions(interp, rc);
          let code = SurfTcl._getErrorCode(retopts);
          let info = SurfTcl._getErrorInfo(retopts);
          throw new TclException(code, result, info, { cause: script });
        }
        return result;
      } finally {
        objs.forEach((obj) => { obj.release() });
        if (retopts) SurfTcl._releaseReturnOptions(retopts);
      }
    },

    // FIXME FIXME FIXME(dther) ['string'] IS A LIE. The string is passed onto the stack, which *WILL* silently truncate on a stack overflow.
    // My current solution to this is to let JS create new Tcl_Objs, which must then be passed as pointers.
    _initJsStringObj:    Module.cwrap('SurfTcl_InitJsStringObj',     'number', ['number']),
    _getJsStringObjRep:  Module.cwrap('SurfTcl_GetJsStringObjRep',   'number', ['number']),
    _releaseJsStringObj: Module.cwrap('SurfTcl_ReleaseJsStringObj',     null,  ['number']),

    _getReturnOptions: Module.cwrap('SurfTcl_GetReturnOptions', 'number', ['number', 'number']),
    _getErrorCode: Module.cwrap('SurfTcl_GetErrorCode', 'string', ['number']),
    _getErrorInfo: Module.cwrap('SurfTcl_GetErrorInfo', 'string', ['number']),
    _releaseReturnOptions: Module.cwrap('SurfTcl_ReleaseReturnOptions', null, ['number']),
    
    js: JsFunctionRegistry,
    _appendJsErrorCode: Module.cwrap('SurfTcl_AppendJsErrorCodeElement',   null,   ['string']),
    _setJsResult:       Module.cwrap('SurfTcl_SetJsResultString',          null,   ['string']),
    _registerJsFn:      Module.cwrap('SurfTcl_RegisterJsFn',             'number', ['string', 'number']),
    _revokeJsFn:        Module.cwrap('SurfTcl_RevokeJsFn',               'number', ['string']),

    chan: SurfTclChanRegistry,
    _chanWrite:         Module.cwrap('SurfTcl_ChanWrite',               'number', ['string', 'number', 'number']),
    _chanCloseFromJs:   Module.cwrap('SurfTcl_ChanCloseFromJs',         'number', ['string']),
    _chanExists:        Module.cwrap('SurfTcl_ChanExists',              'number', ['string']),
    _chanNames:         Module.cwrap('SurfTcl_ChanNames',               'string', []),

    // TODO(dther) GrantEval should be in a .mjs file that's only optionally imported, now that I've made peace with .mjs files.
    GrantEval() {
      // Grants `surftcl::js::call eval` privileges to the interpreter.
      // scoped such that `this` and `surftcl` are bound to the runtime after
      // initialisation, and anything in this module is accessible.

      // TODO(dther) The scoping is potentially surprising. It also prevents
      // the accumulation of state by default. I need to document it,
      // and explain the escape hatch: `(0, eval)(...)`
      let surftcl = this; // TODO(dther) remove this. The canonical way to access the runtime is "this".
      this.js.register("eval", (args) => {
        // TODO(dther) I'm still of two minds regarding "this" referring to the runtime.
        // It would be better for it to refer to the currently executing interpreter.
        // Really, the registry should be per-interpreter.
        let r = eval(args[0]);
        if (r === undefined) return "";
        if (typeof r === "object") return JSON.stringify(r);
        return String(r);
      });
    },
    // DEFER(better packaging) Right now, the blessed way to load JS code is
    // to just eval it directly. This is known as "bad practice" in general JS,
    // but is genuinely fine here, since our trust surface is "loaded as a zip file,
    // and therefore has access to the JS source code and the host's content policy."
    //
    // At some point, it would be better to have a mechanism built around a command
    // (let's say, `surftcl::js::source` or `require` or `import` or `load`)
    // that inlines a .js file when it can, but opts instead to retrieve the file
    // as an ES6 module when it can't. "When it can't" in this case means
    // "pages which disallow unsafe-eval in their Content-Security-Policy header."
    // Since SurfTcl is primarily meant to be used by single developers who can decide their
    // CSP, this is currently fine, but it locks out using SurfTcl on, say,
    // a web host which declares that no unsafe evals can occur inside any script.
    //
    // ES6 modules are robust and continue working in this situation, but are built around
    // browser assumptions that make them awkward to use as a packaging system for SurfTcl.
    //
    // We can't inline the `export` keyword because it doesn't exist in regular JS,
    // but a .js with no exports is a module with no external namespace, so the only route
    // is through a global that we'd probably name `globalThis.SurfTclPackageRegistry` or something.
    //
    // Bigger issue: ES6 modules need to be real files. They can't be in a ZipFS.
    // As a result, the "A zip file is all you need for both Web and Desktop" story stops working here.
    // I don't want the inconvenient case to be the default case, so I'm deciding that this
    // isn't a priority until users begin requesting it.

    // NOTE(dther) 2026-10-14: In response to above? Tcl shouldn't load JS code. SurfTcl's zip holds a *executable manifest*
    // that's run inside a tiny safe interp (for convenience macros + runtime checks)
    // that the host populates with information the application is allowed to know about.
    // The manifest lists names of SurfTcl-compatible modules, and if they're there, they're automatically loaded in. If they're not,
    // then an error is emitted that can be caught and handled by the executed manifest.
    // This hands more power to JS, but my justification for this is that JS code should generally belong to JS.

    // TODO(dther) move RevokeEval to its own .mjs, alongside GrantEval, and make it per SurfTcl Interp, for that matter
    RevokeEval() { this.js.revoke("eval") },
    RevokeEvalPermanently() {
      this.GrantEval = () => {
        throw new Error("Can't re-grant eval after SurfTcl.RevokeEvalPermanently()");
      };
      this.RevokeEval();
    },

    // FIXME(dther) this error surface doesn't work right, yet. Ironic.
    // Failure surface. The floor is honesty, not an implicit white lie.
    //
    // The default onError handler fires three channels: stderr (visible
    // in the terminal if wired, console.error otherwise), the JS console
    // (implicit via stderr's fallback), and an alert() that names a
    // contact point. If the page set `surftcl.supportURL`, the alert tells
    // the user where to report. If not, the alert confesses that the
    // developer didn't name one — which is the truthful state of the
    // world, and the kind of pressure that gets supportURL set.
    //
    // Pages can override `surftcl.onError` to route errors anywhere they
    // want (Sentry, an in-app toast, /dev/null). Overriding IS the
    // acceptance of responsibility — the floor moves with the developer's
    // explicit choice, never silently.
    //
    // Projects that ship the "developer has not named a point of
    // contact" alert are unsupported by upstream until they either
    // set supportURL or replace onError. Both are easy. The default
    // is calibrated to make either choice obvious.
    supportURL: null,

    onError(context, error) {
      var msg = "[" + context + "] " + ((error && error.message) || String(error));
      stderr.sink("surftcl error: " + msg + "\n");
      if (typeof alert === "function") {
        if (this.supportURL) {
          alert("A fatal surftcl error has occurred.\n\n" +
                "Please report it via: " + this.supportURL +
                "\n\nDetails: " + msg);
        } else {
          alert("A fatal surftcl error has occurred but the developer " +
                "has not named a point of contact through " +
                "surftcl.supportURL.\n\nDetails: " + msg);
        }
      }
    }
  };

  // Finally, so that we can access this runtime from the WASM side...
  Module['SurfTcl'] = SurfTcl;

  // Tcl's stdin is the "stdin" surftcl channel (installed C-side before
  // anything could acquire the fd-0 device); the facade keeps the
  // historical page-facing shape, write(text) and close().
  SurfTcl.stdin = SurfTcl.chan.attach("stdin");

  // TODO(dther) this probably isn't the right place to add JSON support.
  // This only adds stuff to the JS function registry. User friendly commands
  // are added later on. I'd prefer this to be unified somehow.
  InterpJSONParser.grant();

  // this is only for testing
  SurfTcl.__JsStringTclObj = JsStringTclObj;
}

await createSurfTcl(Module);

// See SURFTCL_VERSION in `opt/surftcl.h`. Single source of truth.
export const VERSION = SurfTcl.Eval("package provide surftcl");
export default SurfTcl;