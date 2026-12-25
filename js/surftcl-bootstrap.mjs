// SurfTcl module entry point
// Performs the necessary runtime initialization for SurfTcl,
// exporting the "SurfTcl" object by default, which contains
// SurfTcl's public JS API.
//
//   import SurfTcl from "./surftcl-bootstrap.mjs";
//
//   const { Interp, BridgedJsFunction } = SurfTcl;
//   SurfTcl.stdout.onText = (text) => console.log(text);
//
//   const interp = new Interp();
//   interp.Eval("expr {6 * 7}");                          // "42"
//
//   new BridgedJsFunction("com.example.greet",
//       (interp, name) => `hello, ${name}`, { interps: [interp] });
//   interp.Eval("::surftcl::js::call com.example.greet world");

import createSurfTcl from "./surftcl.mjs"

// The Module object configures Emscripten glue code,
// and will be further populated at runtime.
//
// See the following docs for more info:
//   https://emscripten.org/docs/api_reference/module.html
export const Module = {
  noInitialRun: false,
  noExitRuntime: true,
};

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
   * src/surftclAppInit.c) throws one straight through the wasm frames,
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

// Whatever was thrown through the wasm frames: a TclPanic, a wasm trap, or a
// JS stack overflow. C code never got to put its own affairs in order, so
// nothing on that side can be trusted afterwards.
let fatal = null;

// `interp` is whose time limit applies. Without one, it's up to each
// interpreter that has something to do.
function enterTcl(call, interp = null) {
  if (fatal) {
    throw new TclPanic("SurfTcl stopped after an earlier fatal error. Reload the page.", { cause: fatal });
  }
  backToTcl();
  const outer = clock;
  if (outer === STOPPED_CLOCK) Module._SurfTcl_ForgetMemoryUse();
  clock = { interp, start: countedTime(), stopped: false };
  try { return call(); }
  catch (e) { throw fatal = e; }
  finally {
    if (clock.stopped && !fatal) Module._SurfTcl_ResumeStopped();
    clock = outer;
    if (outer === STOPPED_CLOCK) warnAboutMemory();
    leavingTcl();
    takeTurnWithin(SOON);  // There may be something new to do.
  }
}

// TIME LIMIT -----------------------------------------------------------------

// A runaway script freezes the page, and only Tcl itself can stop it. As it goes
// along, it asks here whether its time is up (src/surftclLimit.c).
//
// There's a clock for each call into Tcl, one inside another. It keeps running
// while Tcl calls the page's functions, or a loop that does so would last far
// too long. But an alert() stays up until somebody closes it, and that isn't the
// script's fault. So a stretch of JS as long as that isn't counted.
const DIALOG = 1000;  // ms

const STOPPED_CLOCK = { interp: null, start: Infinity };  // when Tcl isn't running
let clock = STOPPED_CLOCK;
let leftTcl = 0, notCounted = 0;

const countedTime = () => performance.now() - notCounted;

function leavingTcl() { leftTcl = performance.now(); }

function backToTcl() {
  const away = performance.now() - leftTcl;
  if (away > DIALOG) notCounted += away;
}

// ptr is the interpreter that's running, or 0 if Tcl can't tell, which is when it
// waits for an event. One that got there by way of another's Eval, through
// [update], has whichever limit is longer.
function outOfTime(ptr) {
  let limit = clock.interp?.timeLimit ?? 0;
  if (ptr !== 0) limit = Math.max(limit, Interp.get(ptr)?.timeLimit ?? Infinity);
  else if (!clock.interp) limit = Math.max(...Array.from(Interp._live.values(), (interp) => interp.timeLimit));
  const up = countedTime() - clock.start > limit;
  clock.stopped ||= up;
  return up;
}

let warned = false;

// The heap never shrinks, so nothing is missed by looking once Tcl has finished.
function warnAboutMemory() {
  if (warned || Module.HEAPU8.length <= SurfTcl.memoryWarning) return;
  warned = true;
  const mb = Math.round(SurfTcl.memoryWarning / 2 ** 20);
  console.warn(`SurfTcl: Tcl is using over ${mb} MB of memory. A phone may close this page. `
    + "(SurfTcl.memoryWarning sets when this appears.)");
}

// EVENT LOOP -----------------------------------------------------------------

// The browser runs the event loop, and Tcl gets a turn once a frame. But a tab
// that nobody can see draws no frames, and `after 1000` can't wait for someone
// to look. So there is always a timeout as well, for whenever Tcl next has
// something to do. While there are frames, they get there first.
//
// Browsers slow down the timeouts of a hidden tab, and Tcl's along with them.
const SOON = 100;  // ms. Longer than a frame, so that a busy Tcl still gets one turn in each.

let timeout, due = Infinity;

function takeTurnWithin(ms) {
  const at = performance.now() + ms;
  if (at >= due) return;
  clearTimeout(timeout);
  timeout = setTimeout(takeTurn, ms);
  due = at;
}

function takeTurn() {
  if (fatal) return;
  const wait = enterTcl(() => Module._SurfTcl_TakeTurn());
  clearTimeout(timeout);
  due = Infinity;
  if (wait >= 0) takeTurnWithin(Math.max(wait, SOON));
}

function takeTurnEachFrame() {
  takeTurn();
  globalThis.requestAnimationFrame?.(takeTurnEachFrame);
}

// STRINGS --------------------------------------------------------------------

// Everything is a String, and all of them cross between JS and Tcl as
// Tcl_Objs on the wasm heap. (Emscripten's own string arguments travel on the
// stack, and one longer than the stack overwrites whatever lies beyond it.)
//
// Tcl's internal encoding is UTF-8 with one exception: NUL is the two bytes
// C0 80, so that it can't be mistaken for the end of a C string. Those bytes
// mean nothing in real UTF-8, so finding C0 is enough to know what it is.
//
// Half of a surrogate pair isn't a character, and becomes U+FFFD going in
// either direction, as it does everywhere else that JS strings get encoded.

const Encoder = new TextEncoder();
const Decoder = new TextDecoder("utf-8", { ignoreBOM: true });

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

  constructor (str) {
    const length = JsStringTclObj.tclUtfLength(str);
    this.ptr = Module._SurfTcl_InitJsStringObj(length);
    if (this.ptr === 0) throw new Error(`SurfTcl.JsStringTclObj: Not enough memory to pass a string of length ${length}.`);

    let at = Module._SurfTcl_GetObjRep(this.ptr);
    const end = at + length;
    const heap = Module.HEAPU8;
    str.split('\0').forEach((part, i) => {
      if (i) { heap[at++] = 0xC0; heap[at++] = 0x80; }
      at += Encoder.encodeInto(part, heap.subarray(at, end)).written;
    });
  };

  release() {
    Module._SurfTcl_ReleaseObj(this.ptr);
    // This object is now invalid.
    this.ptr = null;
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

function tclObjToString(obj) {
  const start = Module._SurfTcl_GetObjRep(obj);
  const end = start + Module._SurfTcl_GetObjLength(obj);
  let bytes = Module.HEAPU8.subarray(start, end);
  if (bytes.includes(0xC0)) {
    bytes = bytes.slice();
    let length = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0xC0) { bytes[length++] = 0; i++; }
      else bytes[length++] = bytes[i];
    }
    bytes = bytes.subarray(0, length);
  }
  return Decoder.decode(bytes);
}

function withTclObj(str, use) {
  const obj = new JsStringTclObj(str);
  try { return use(obj.ptr); }
  finally { if (!fatal) obj.release(); }
}

// The list has no references yet: whatever it is given to takes the first.
function newTclList(strings) {
  const list = Module._Tcl_NewListObj(0, 0);
  for (const str of strings) {
    withTclObj(str, (obj) => Module._Tcl_ListObjAppendElement(0, list, obj));
  }
  return list;
}

function returnOptions(interpPtr, code, ...keys) {
  const options = Module._Tcl_GetReturnOptions(interpPtr, code);
  const values = keys.map((key) => withTclObj(key, (keyObj) => {
    const value = Module._SurfTcl_GetDictValue(options, keyObj);
    return value === 0 ? "" : tclObjToString(value);
  }));
  Module._SurfTcl_ReleaseObj(options);
  return values;
}

function exceptionFrom(interpPtr, code, script) {
  const message = tclObjToString(Module._Tcl_GetObjResult(interpPtr))
    || `command returned bad code: ${code}`;
  const [errorCode, errorInfo] = returnOptions(interpPtr, code, "-errorcode", "-errorinfo");
  return new TclException(errorCode || "NONE", message, errorInfo, { cause: script });
}

// INTERPRETERS ---------------------------------------------------------------

export class Interp {
  /* A Tcl interpreter. Make as many as you like: they share the standard
   * channels and the file system, and nothing else. JS functions and channels
   * belong to the interpreter they were given to or opened by.
   *
   * An interpreter lives until .delete() is called; dropping the last JS
   * reference to it doesn't free it, since Tcl may have events scheduled.
   */
  static _live = new Map();  // Tcl_Interp pointer -> Interp

  // Tcl limits its own nesting, but JS that calls Tcl that calls JS runs out of
  // the browser's stack long before that, which is fatal rather than an error.
  // Chromium's was good for about 280 levels in the worst case measured.
  static _depth = 0;
  static _MAX_DEPTH = 100;

  static get(ptr) { return this._live.get(ptr); }

  deleted = false;

  // How long one call into this interpreter may hold up the page, in ms. After
  // that the script is stopped, with a "time limit exceeded" error that it can't
  // catch. That includes the time spent in whatever it calls, but not in waiting
  // for someone to close an alert(). Set it to Infinity for no limit.
  //
  // An interpreter made by Tcl's [interp create] goes by its parent's.
  timeLimit = 10_000;

  constructor() {
    this._ptr = enterTcl(() => Module._SurfTcl_CreateInterp());
    Interp._live.set(this._ptr, this);
    for (const bridged of JsonFunctions) bridged.grant(this);
    const code = enterTcl(() => Module._SurfTcl_AppInit(this._ptr), this);
    if (code !== TclResult.CODES.ok) {
      const e = exceptionFrom(this._ptr, code);
      this.delete();
      throw e;
    }
  }

  Eval(script) {
    /* Evaluates a script at global scope and returns its result as a string.
     * Throws a TclException if the script fails.
     */
    if (this.deleted) throw new Error("SurfTcl.Interp: this interpreter was deleted");
    if (Interp._depth >= Interp._MAX_DEPTH) {
      throw new TclException("TCL LIMIT STACK", "too many nested evaluations (infinite loop?)", "", { cause: script });
    }
    const ptr = this._ptr;
    Interp._depth++;
    Module._Tcl_Preserve(ptr);
    try {
      let code = withTclObj(script, (obj) =>
        enterTcl(() => Module._SurfTcl_EvalObj(ptr, obj), this));
      // There's nothing left to [return] from, so what counts is its -code.
      if (code === TclResult.CODES.return) {
        code = Number(returnOptions(ptr, code, "-code")[0]);
      }
      if (code !== TclResult.CODES.ok) throw exceptionFrom(ptr, code, script);
      return tclObjToString(Module._Tcl_GetObjResult(ptr));
    } finally {
      Interp._depth--;
      if (!fatal) Module._Tcl_Release(ptr);
    }
  }

  delete() {
    if (this.deleted) return;
    this.deleted = true;
    enterTcl(() => Module._Tcl_DeleteInterp(this._ptr), this);
  }

  functionNames() {
    /* The handles of the BridgedJsFunctions this interpreter may call. */
    return BridgedJsFunction.grantedTo(this);
  }

  channelNames() {
    /* The names of the channels this interpreter has opened. */
    return BridgeChannel._openedBy(this).map((channel) => channel.name);
  }

  channel(name) {
    /* The JS end of a channel opened with `surftcl::chan open NAME`. */
    const found = BridgeChannel._openedBy(this).find((channel) => channel.name === name);
    if (!found) throw new Error('no such channel: ' + name);
    return found;
  }

  // For the commands in src/, which return the code to Tcl.
  _setResult({ code, value, options }) {
    withTclObj(value, (obj) => Module._Tcl_SetObjResult(this._ptr, obj));
    if (code === TclResult.CODES.error) {
      Module._Tcl_SetObjErrorCode(this._ptr, newTclList(options.errorCode));
    }
    return code;
  }

  _setListResult(strings) {
    Module._Tcl_SetObjResult(this._ptr, newTclList(strings));
    return TclResult.CODES.ok;
  }

  // Called by Tcl once the interpreter is really gone, whoever deleted it.
  static _forget(ptr) {
    const interp = this.get(ptr);
    interp.deleted = true;
    this._live.delete(ptr);
    for (const bridged of BridgedJsFunction._table.values()) bridged.revoke(interp);
  }
}

// JS FUNCTIONS ---------------------------------------------------------------

export class BridgedJsFunction {
  /* A BridgedJsFunction is a JS function that can be called from Tcl code
   * through `::surftcl::js::call <handle> ...`, by the interpreters that it
   * has been granted to and no others.
   *
   * The handle must be a unique and human-readable string for each
   * BridgedJsFunction, so it is *recommended* that they should be named using
   * reverse domain names. The function belongs to the page as a whole, which
   * is why handles can't be reused; the permission to call it belongs to each
   * interpreter.
   *
   * The function must be of the signature `fn(interp, ...args)`, where
   * `interp` is the SurfTcl.Interp that called it, and every argument is a
   * string. Anything richer than a string is up to the caller to serialize;
   * JSON is the obvious choice.
   *
   * Options:
   *   interps            an array of Interps to grant the function to
   *   minArgs, maxArgs   how many arguments it takes, not counting `interp`.
   *                      Any number, if left out.
   *
   * What the function returns becomes the result of the Tcl command:
   *
   *   TclResult object   -> Sets return options directly. See the TclResult object.
   *   undefined, null    -> Tcl result is "", code is TCL_OK
   *   any other value    -> Tcl result is String(value), code is TCL_OK,
   *                         unless value fails to be converted to a String,
   *                         in which case, TCL_ERROR with code
   *                         `SURFTCL JS BADTYPE ${Object.prototype.toString.call(value)}`.
   *   thrown TclResult   -> Same as returning it.
   *   thrown Error/Primitive -> TCL_ERROR with a result based on String(e),
   *                          and error code is set to
   *                          `SURFTCL JS THREW ${e.name ?? Object.prototype.toString.call(e)}`
   *
   * Granting something broad (like `eval`, see surftcl-eval.mjs) and revoking
   * it again once the trusted part of the application has loaded is the
   * intended way to use this. SurfTcl is a polite guest — what it can do is
   * exactly what the host gave it, and only for as long as the host allows.
   */
  static _table = new Map();  // handle -> BridgedJsFunction

  static get(handle) { return this._table.get(handle); }

  static grantedTo(interp) {
    return [...this._table.values()]
      .filter((bridged) => bridged._interps.has(interp))
      .map((bridged) => bridged.handle);
  }

  _interps = new Set();

  constructor(handle, fn, { interps = [], minArgs = 0, maxArgs = Infinity } = {}) {
    if (typeof handle !== 'string' || BridgedJsFunction.get(handle)) {
      throw new TypeError(`SurfTcl.BridgedJsFunction: handle must be a string that isn't in use, got: ${String(handle)}`);
    }
    if (typeof fn !== 'function') {
      throw new TypeError('SurfTcl.BridgedJsFunction: fn must be a JS function');
    }
    // Waiting for a Promise means suspending Tcl, which would take JSPI.
    if (Object.prototype.toString.call(fn) === '[object AsyncFunction]') {
      throw new TypeError("SurfTcl.BridgedJsFunction: can't bridge async functions");
    }
    Object.assign(this, { handle, fn, minArgs, maxArgs });
    for (const interp of interps) this.grant(interp);
    BridgedJsFunction._table.set(handle, this);
  }

  grant(interp) {
    if (!(interp instanceof Interp)) throw new TypeError('SurfTcl.BridgedJsFunction: can only grant to a SurfTcl.Interp');
    if (!interp.deleted) this._interps.add(interp);
  }

  // Returns whether there was a grant to revoke.
  revoke(interp) { return this._interps.delete(interp); }

  static _call(interp, handle, ...args) {
    // DEFER(js load testing) A Map lookup per JS call is a potential bottleneck.
    const bridged = this.get(handle);
    if (!bridged?._interps.has(interp)) {
      return TclResult.error(`no such JS function: "${handle}"`, { errorCode: ['SURFTCL', 'JS', 'NOTFOUND'] });
    }
    if (args.length < bridged.minArgs || args.length > bridged.maxArgs) {
      return TclResult.error(`wrong # args for JS function "${handle}"`, { errorCode: ['TCL', 'WRONGARGS'] });
    }

    let ret;
    try {
      leavingTcl();
      try { ret = bridged.fn(interp, ...args); }
      finally { backToTcl(); }
    } catch (e) {
      if (fatal) throw e;

      if (e instanceof TclResult) return e;

      // DEFER(nested Tcl-Js errors) a special case for handling a TclException that preserves errorInfo
      // would allow for arbitrarily re-entrant calls to return the entire call stack.
      let msg;
      try { msg = `SurfTcl JS call threw ${String(e)}` }
      catch {
        msg = `SurfTcl JS call threw a non-serialisable ${Object.prototype.toString.call(e)}`
      }

      // DEFER(errorInfo support) Errors may have the propery ".stack", which provides
      // a stack trace. The format is unspecified, but in general, can be converted into
      // a helpful string. It is probably a good idea to append it to errorInfo.
      return TclResult.error(msg, {
        errorCode: ['SURFTCL', 'JS', 'THREW', String(e?.name ?? Object.prototype.toString.call(e))]
      });
    }

    // DEFER(errorInfo support) how __should__ we support errorInfo? Append-only? I think append-only.
    // See Tcl_AddErrorInfo.
    if (ret instanceof TclResult) return ret;
    try { return TclResult.ok(ret); }
    catch {
      const type = Object.prototype.toString.call(ret);
      return TclResult.error(`SurfTcl JS call returned non-serializable ${type}`, {
        errorCode: ['SURFTCL', 'JS', 'BADTYPE', type]
      });
    }
  }
}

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

// CHANNELS -------------------------------------------------------------------

export class BridgeChannel {
  /* The JS end of a surftcl channel (src/surftclChan.c). Tcl opens channels
   * with `surftcl::chan open NAME`, and the page picks up the other end:
   *
   *   const channel = interp.channel("events");
   *   channel.onData = (bytes) => ...;      // Uint8Array, Tcl -> JS
   *   channel.onText = (text) => ...;       // the same, decoded as UTF-8
   *   channel.write("payload");             // string (UTF-8) or Uint8Array
   *   channel.close();                      // Tcl reader sees EOF after draining
   *
   * close() ends the JS->Tcl direction only; Tcl-side writes still deliver
   * to onData and onText until the Tcl side closes the channel. A channel is
   * inert until the page uses it: Tcl-side writes are dropped, and there is
   * only ever something to read if the page chose to write it. So unlike JS
   * functions, channels need no grant.
   *
   * SurfTcl.stdin, .stdout and .stderr are channels too. They don't belong to
   * any one interpreter, and only go the one way.
   */
  static _live = new Map();  // SurfTcl_BridgeChan pointer -> BridgeChannel

  static get(ptr) { return this._live.get(ptr); }

  static _openedBy(interp) {
    return [...this._live.values()].filter((channel) => channel._interp === interp);
  }

  onData = null;
  onText = null;
  _writable = true;
  _decoder = new TextDecoder("utf-8", { ignoreBOM: true });

  constructor(name, ptr, interp = null) {
    this.name = name;
    this._ptr = ptr;
    this._interp = interp;
    BridgeChannel._live.set(ptr, this);
  }

  write(data) {
    this._checkWritable();
    const bytes = typeof data === 'string' ? Encoder.encode(data) : data;
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('write: expected a string or Uint8Array');
    }
    if (bytes.length > 0) {
      const room = enterTcl(() => Module._SurfTcl_ChanAppend(this._ptr, bytes.length));
      Module.HEAPU8.set(bytes, room);
    }
    return bytes.length;
  }

  close() {
    this._checkWritable();
    this._writable = false;
    enterTcl(() => Module._SurfTcl_ChanEnd(this._ptr));
  }

  _checkWritable() {
    if (!this._writable) throw new Error('channel not open for writing: ' + this.name);
  }

  // Called from Tcl's output proc, which has no use for a JS error: a failing
  // callback goes to the failure surface instead. Should that fail as well, the
  // console is all that's left, since nothing may be thrown through C.
  _deliver(bytes) {
    leavingTcl();
    try {
      this.onData?.(bytes);
      // Tcl may have stopped halfway through a character.
      const text = this.onText && this._decoder.decode(bytes, { stream: true });
      if (text) this.onText(text);
    } catch (e) {
      if (fatal) throw e;
      try { SurfTcl.onError('chan ' + this.name, e); }
      catch (e) {
        if (fatal) throw e;
        console.error(e);
      }
    } finally {
      backToTcl();
    }
  }

  _closed() {
    this._writable = false;
    BridgeChannel._live.delete(this._ptr);
  }
}

// Tcl's stdin is a BridgeChannel and never reads fd 0, but a script could still
// open /dev/stdin. Left to itself, Emscripten would answer with a prompt().
//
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
Module.stdin = () => null;

// JSON PARSING ---------------------------------------------------------------
//
// Tcl-accessible JSON parsing. This is the primary expected way to hand off data.
// rl_json is the interface I'm copying. No notes. Future versions will be more like it.
// Every interpreter is granted these; tcl/json/ is the package that uses them.

// TODO(dther) json really shouldn't re-parse on every call.
//   Some kind of JS-side table of every JSON blob would work,
//   but then I'd need to write a garbage collector.
//   A custom Tcl_ObjType would handle caches properly for free and it's what rl_json does.
function parseJson(command, blob) {
  try { return JSON.parse(blob); }
  catch (e) { throw TclResult.error(`json::${command}: ${e.message}`, { errorCode: ["JSON", "PARSE"] }); }
}

const hasKey = (value, key) => value !== null && typeof value === "object" && key in value;

function jsonAt(command, blob, path) {
  return path.reduce((value, key, i) => {
    if (hasKey(value, key)) return value[key];
    throw TclResult.error(`json::${command}: no such path: ${JSON.stringify(path.slice(0, i + 1))}`,
        { errorCode: ["JSON", "BAD_PATH"] });
  }, parseJson(command, blob));
}

const JsonFunctions = [
  new BridgedJsFunction("surftcl_json_get", (interp, blob, ...path) => {
    const value = jsonAt("get", blob, path);
    return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
  }, { minArgs: 1 }),

  new BridgedJsFunction("surftcl_json_extract", (interp, blob, ...path) =>
    JSON.stringify(jsonAt("extract", blob, path)), { minArgs: 1 }),

  new BridgedJsFunction("surftcl_json_exists", (interp, blob, ...path) => {
    let value = parseJson("exists", blob);
    for (const key of path) {
      if (!hasKey(value, key)) return "0";
      value = value[key];
    }
    return "1";
  }, { minArgs: 1 }),
];

// ----------------------------------------------------------------------------

const SurfTcl = {
  Module,
  Interp, BridgedJsFunction, BridgeChannel,
  TclResult, TclException, TclPanic,
  stdin: null, stdout: null, stderr: null,  // BridgeChannels, once Tcl is running

  // How much memory all the interpreters together may use, in bytes. When Tcl
  // needs more than this, the script that's running is stopped with a "memory
  // limit exceeded" error that it can't catch.
  //
  // Tcl can never have more than 2GB, and running out is fatal. The default is as
  // much as possible, less what it takes to stop a script safely, so there is
  // little use in setting it higher. Phones may offer far less than this, and
  // close the page instead.
  memoryLimit: 1.75 * 2 ** 30,

  // How much memory Tcl may use before the JS console says so, once, in bytes.
  // iOS is reported to be reliable up to about 300MB. Anybody can read the
  // console, so whether this belongs there is for the page to decide: raise it if
  // you know your page needs more, or set it to Infinity to never hear of it.
  memoryWarning: 300 * 2 ** 20,

  loadZip(data, mountPoint) {
    /* Mounts a zip file where every interpreter can read it, and returns the
     * path that it's at. This is how to give Tcl files:
     *
     *   const zip = await fetch("app.zip");
     *   const app = SurfTcl.loadZip(await zip.arrayBuffer(), "app");
     *   interp.Eval(`source ${app}/main.tcl`);      // app is "//zipfs:/app"
     *
     * data is an ArrayBuffer or a Uint8Array, and Tcl keeps its own copy. Tcl
     * won't take one over 64MB. `zipfs unmount` undoes this.
     */
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError("loadZip: expected an ArrayBuffer or Uint8Array");
    }
    const copy = enterTcl(() => Module._Tcl_AttemptAlloc(bytes.length));
    if (copy === 0) throw new Error(`loadZip: not enough memory for ${bytes.length} bytes`);
    Module.HEAPU8.set(bytes, copy);
    const interp = enterTcl(() => Module._SurfTcl_CreateInterp());  // for the result
    try {
      const code = withTclObj(mountPoint, (obj) => enterTcl(() =>
        Module._TclZipfs_MountBuffer(interp, copy, bytes.length, Module._SurfTcl_GetObjRep(obj), 1)));
      if (code !== TclResult.CODES.ok) throw exceptionFrom(interp, code);
      return tclObjToString(Module._Tcl_GetObjResult(interp));
    } finally {
      if (!fatal) {
        Module._Tcl_Free(copy);
        Module._Tcl_DeleteInterp(interp);
      }
    }
  },

  // Failure surface. The floor is honesty, not an implicit white lie.
  //
  // The default onError handler tells two audiences: whoever reads
  // stderr (the terminal if it's wired up, the JS console otherwise),
  // and the user, through an alert() that names a contact point. If
  // the page set `surftcl.supportURL`, the alert tells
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
    var text = "surftcl error: " + msg + "\n";
    try { this.stderr.onText(text); }
    catch { console.error(text); }  // not wired up, or it's what went wrong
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
  },

  // For the C side, which has no other way to reach into this module.
  tclObjToString,
  _outOfTime: outOfTime,
  _stopping() { clock.stopped = true; },
  _panicked(message) {
    fatal = new TclPanic(message);
    try { this.onError("panic", fatal); } catch {}
    return fatal;
  },

  // this is only for testing
  __JsStringTclObj: JsStringTclObj,
};

// Where stdout and stderr go until the page says otherwise. The console can only
// show whole lines, and Tcl writes [puts stderr] as two pieces.
function consoleWriter(name) {
  let line = "";
  const flush = () => {
    if (line !== "") console.log(`SurfTcl ${name}: ${line}`);
    line = "";
  };
  return (text) => {
    if (line === "") queueMicrotask(flush);
    line += text;
    if (line.endsWith("\n")) flush();
  };
}

// Before createSurfTcl runs, so that even a panic in main() can be reported.
Module.SurfTcl = SurfTcl;
await createSurfTcl(Module);
["stdin", "stdout", "stderr"].forEach((name, fd) => {
  const channel = SurfTcl[name] = new BridgeChannel(name, Module._SurfTcl_OpenStdChan(fd));
  if (name === "stdin") return;
  channel._writable = false;
  channel.onText = consoleWriter(name);
});
takeTurnEachFrame();

// See SURFTCL_VERSION in `src/surftcl.h`. Single source of truth.
export const VERSION = Module.UTF8ToString(Module._SurfTcl_GetVersion());
export default SurfTcl;
