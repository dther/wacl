#!/usr/bin/env node
// Tests that a script which takes too long, or too much memory, is stopped, and
// that nothing else is. The suites can't: they run inside a single call into Tcl,
// and so against a single clock.
//
// Usage:  node tests/limits.mjs   (or `make test`, which builds first)

import assert from 'node:assert/strict';
import SurfTcl from '../build/surftcl-bootstrap.mjs';

const { Interp, BridgedJsFunction, TclException } = SurfTcl;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function newInterp(timeLimit) {
  const interp = new Interp();
  interp.timeLimit = timeLimit;
  return interp;
}

function elapsed(run) {
  const start = performance.now();
  run();
  return performance.now() - start;
}

const isTimeLimit = (e) => e instanceof TclException
  && e.errorCode === 'TCL LIMIT TIME' && e.errorMessage === 'time limit exceeded';

function stops(interp, script, atMost = interp.timeLimit + 400) {
  const ms = elapsed(() => assert.throws(() => interp.Eval(script), isTimeLimit, script));
  assert.ok(ms >= interp.timeLimit && ms < atMost, `${script}: stopped after ${ms}ms`);
}

// Keeps Tcl, or JS, busy for a while.
const BUSY = 'proc busy ms {set end [expr {[clock milliseconds] + $ms}]; while {[clock milliseconds] < $end} {}}';
const hold = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };

assert.equal(new Interp().timeLimit, 10_000);

// ---- What gets stopped ----

const interp = newInterp(200);
interp.Eval(BUSY);
new BridgedJsFunction('nop', () => '', { interps: [interp] });

stops(interp, 'while 1 {}');
stops(interp, 'while 1 {catch {while 1 {}}}');
stops(interp, 'proc f {} {tailcall f}; f');
stops(interp, 'while 1 {surftcl::js::call nop}');
stops(interp, 'try {while 1 {}} finally {while 1 {}}');

// A wait for a timer goes round in circles until it's due.
const waited = elapsed(() => assert.throws(() => interp.Eval('after 60000 {set x 1}; vwait x')));
assert.ok(waited < 600, `gave up waiting after ${waited}ms`);

// Being stopped does no lasting harm, right from the next command.
assert.throws(() => interp.Eval('while 1 {}'), isTimeLimit);
assert.equal(interp.Eval('catch {expr {1 / 0}} message; set message'), 'divide by zero');

// ---- Interpreters made by Tcl ----

// They go by their parent's limit, and don't inherit a deadline that passes.
interp.Eval('interp create old; interp create -safe safe; old eval {interp create nested}');
await sleep(300);
for (const child of ['old', 'safe', '{old nested}']) {
  assert.equal(interp.Eval(`interp eval ${child} {catch {error oops} m; set m}`), 'oops');
  stops(interp, `interp eval ${child} {while 1 {}}`);
  assert.equal(interp.Eval(`interp eval ${child} {catch {error oops} m; set m}`), 'oops');
}

// One that a script limits for itself stays limited.
assert.throws(() => interp.Eval(`
  interp create limited
  interp limit limited time -seconds [expr {[clock seconds] - 1}]
  interp eval limited {while 1 {}}
`), /time limit exceeded/);
interp.Eval('interp delete limited');

// ---- What doesn't ----

const patient = newInterp(1500);
patient.Eval(BUSY);
patient.Eval('busy 600');

const unlimited = newInterp(Infinity);
unlimited.Eval(BUSY);
unlimited.Eval('busy 600');

// Each interpreter's clock starts when it's called, however late that is.
new BridgedJsFunction('ask', () => interp.Eval('busy 100; set answer 42'), { interps: [patient] });
assert.equal(patient.Eval('busy 500; surftcl::js::call ask'), '42');

// The same goes for its events, if they run during another one's [update].
interp.Eval('after 0 {busy 100; set updated 1}');
patient.Eval('busy 500; update');
assert.equal(interp.Eval('set updated'), '1');

// Someone took their time over an alert().
new BridgedJsFunction('alert', () => hold(1200), { interps: [interp] });
assert.equal(interp.Eval('busy 50; surftcl::js::call alert; busy 50; set ok yes'), 'yes');

// But calling back into Tcl is no way round the limit.
new BridgedJsFunction('again', () => interp.Eval('while 1 {}'), { interps: [interp] });
stops(interp, 'while 1 {catch {surftcl::js::call again}}', 1000);

// ---- Events ----

// The error is reported like any other in an event, and the next one still runs.
interp.Eval(`
  proc report {message options} { set ::reported $message }
  interp bgerror {} report
  after 0 {while 1 {}}
  after 10 {set next ran}
`);
await sleep(700);
assert.equal(interp.Eval('list $reported $next'), '{time limit exceeded} ran');

interp.Eval('unset reported; after 0 {while 1 {catch {surftcl::js::call again}}}');
await sleep(1000);
assert.equal(interp.Eval('set reported'), 'time limit exceeded');

// ---- Memory ----

// The heap never shrinks, so every limit here is a little more than it has now.
const MB = 2 ** 20;
const heap = () => SurfTcl.Module.HEAPU8.length;
const allow = (bytes) => { SurfTcl.memoryLimit = heap() + bytes; };

function fillsUp(interp, script) {
  allow(10 * MB);
  assert.throws(() => interp.Eval(script), (e) => e instanceof TclException
    && e.errorCode === 'TCL LIMIT MEMORY' && e.errorMessage.endsWith('memory limit exceeded'), script);
  assert.equal(interp.Eval('catch {expr {1 / 0}} message; set message'), 'divide by zero');
}

assert.equal(SurfTcl.memoryLimit, 1.75 * 2 ** 30);
assert.equal(SurfTcl.memoryWarning, 300 * MB);

const warnings = [];
console.warn = (message) => warnings.push(message);
SurfTcl.memoryWarning = Infinity;

const greedy = newInterp(20_000);
new BridgedJsFunction('elsewhere', () => interp.Eval('expr 1'), { interps: [greedy] });
const HOARD = 'proc hoard {} {while 1 {lappend l [string repeat a 10000]}}';
greedy.Eval(`${HOARD}; interp create child; child eval {${HOARD}}; interp create -safe safe; safe eval {${HOARD}}`);

fillsUp(greedy, 'hoard');
fillsUp(greedy, 'proc f {} {while 1 {catch {lappend l [string repeat a 10000]}}}; f');
fillsUp(greedy, 'proc g {} {while 1 {lappend l [string repeat a 10000]; surftcl::js::call elsewhere}}; g');
for (const child of ['child', 'safe']) {
  fillsUp(greedy, `${child} eval hoard`);
  assert.equal(greedy.Eval(`${child} eval {expr {6 * 7}}`), '42');
}

// A child that wasn't running isn't affected.
greedy.Eval('child eval {after 0 {set idle ran}}');
fillsUp(greedy, 'hoard');
await sleep(100);
assert.equal(greedy.Eval('child eval {set idle}'), 'ran');

allow(10 * MB);
greedy.Eval(`
  proc report {message options} { set ::reported $message }
  interp bgerror {} report
  after 0 hoard
  after 10 {set next ran}
`);
await sleep(1000);
assert.equal(greedy.Eval('list $reported $next'), '{memory limit exceeded} ran');

// Tcl can't make an interpreter halfway, so it's stopped after that.
fillsUp(greedy, 'while 1 {interp create}');

// The page can take what it likes, and the next script isn't blamed for it.
allow(10 * MB);
const before = heap();
assert.throws(() => SurfTcl.loadZip(new Uint8Array(before), 'not-a-zip'));
assert.ok(heap() > SurfTcl.memoryLimit);
assert.equal(greedy.Eval('for {set i 0} {$i < 1000} {incr i} {}; set i'), '1000');

SurfTcl.memoryLimit = Infinity;
const size = heap();
assert.equal(greedy.Eval(`string length [string repeat a ${size}]`), String(size));

// All that went unremarked, as asked. Otherwise, the page is told just once.
assert.ok(heap() > 300 * MB);
assert.deepEqual(warnings, []);
SurfTcl.memoryWarning = 300 * MB;
greedy.Eval('expr 1');
greedy.Eval('expr 1');
assert.equal(warnings.length, 1);
assert.match(warnings[0], /over 300 MB/);

console.log('limits: ok');
process.exit(0);
