#!/usr/bin/env node
// Panic smoke test. Runs as its own process because a Tcl_Panic abandons
// the wasm stack — the module instance is dead afterwards, which is the
// documented TclPanic contract. Asserts that a panic raised in C surfaces
// in JS as a TclPanic with the message intact, even when Tcl was in the
// middle of a [catch], and that the runtime refuses to carry on after it.
//
// Usage:  node tests/panic-smoke.mjs   (or `make test`, which builds first)

import assert from 'node:assert/strict';
import { TclPanic, default as SurfTcl } from '../build/surftcl-bootstrap.mjs';

SurfTcl.stdout.onText = () => {};
SurfTcl.stderr.onText = () => {};
const reported = [];
SurfTcl.onError = (context, error) => reported.push([context, error]);

const interp = new SurfTcl.Interp();
new SurfTcl.BridgedJsFunction('panic', () => {
  const message = new SurfTcl.__JsStringTclObj('smoke test panic');
  SurfTcl.Module._SurfTcl_Panic(message.ptr);
}, { interps: [interp] });

const isPanic = (text) => (e) => e instanceof TclPanic && e.message.includes(text);
assert.throws(() => interp.Eval('catch {::surftcl::js::call panic}'), isPanic('smoke test panic'));
assert.equal(reported.length, 1);
assert.equal(reported[0][0], 'panic');
assert.throws(() => interp.Eval('expr {1 + 1}'), isPanic('Reload the page'));

console.log('panic smoke: ok');
process.exit(0);
