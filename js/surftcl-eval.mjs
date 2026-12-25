// Lets Tcl run any JS it likes: `::surftcl::js::call eval {document.title}`.
//
//   import { GrantEval, RevokeEval } from "./surftcl-eval.mjs";
//
// This is the broadest thing a page can grant, meant for loading packages that
// install JS of their own, and for revoking before anything untrusted runs. A
// page that never imports this file has no `eval` to grant.
//
// The code runs with `this` as the Interp that called, and can use everything
// imported below. Variables it declares are its own; to define a global, assign
// to `globalThis`, or evaluate at global scope with `(0, eval)(...)`.

import SurfTcl, { BridgedJsFunction, BridgeChannel, Interp, TclException, TclPanic, TclResult }
  from "./surftcl-bootstrap.mjs";

function evaluate(script) { return eval(script); }

const evalFunction = new BridgedJsFunction("eval", (interp, script) => {
  const value = evaluate.call(interp, script);
  return typeof value === "object" && !(value instanceof TclResult) ? JSON.stringify(value) : value;
}, { minArgs: 1, maxArgs: 1 });

const sealed = new WeakSet();

export function GrantEval(interp) {
  if (sealed.has(interp)) throw new Error("Can't re-grant eval after RevokeEvalPermanently()");
  evalFunction.grant(interp);
}

export function RevokeEval(interp) { evalFunction.revoke(interp); }

export function RevokeEvalPermanently(interp) {
  sealed.add(interp);
  evalFunction.revoke(interp);
}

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
