#!/usr/bin/env node
// Tests when Tcl gets a turn, and what it does with it. The suites can't: a
// script that is running keeps the browser from drawing a frame at all. So this
// runs under node, which has no frames, and hands them out one at a time.
//
// Usage:  node tests/main-loop.mjs   (or `make test`, which builds first)

import assert from 'node:assert/strict';

let next;
globalThis.requestAnimationFrame = (callback) => { next = callback; };

// Returns how long Tcl held on to the browser, in milliseconds.
function frame() {
  const start = performance.now();
  next(start);
  return performance.now() - start;
}

const { default: SurfTcl } = await import('../build/surftcl-bootstrap.mjs');
const interp = new SurfTcl.Interp();
const LINES = 1000;
interp.Eval(`
  set path /tmp/main-loop.txt
  set f [open $path w]
  puts -nonewline $f [string repeat "a line\\n" ${LINES}]
  close $f
`);

// One event at a time would take a frame for each line.
interp.Eval(`
  set count 0
  set f [open $path]
  fileevent $f readable {
    if {[gets $f line] >= 0} { incr count } else { close $f; set done $count }
  }
`);
let frames = 0;
while (interp.Eval('info exists done') === '0') { frame(); frames++; }
assert.equal(interp.Eval('set done'), String(LINES));
assert.ok(frames < LINES / 10, `${LINES} lines took ${frames} frames`);

// This handler never goes away, and a file is always ready. The frame has to
// end regardless, and leave time for a timer.
interp.Eval(`
  set f [open $path]
  fileevent $f readable { incr count }
  after 20 { set fired 1 }
`);
const busy = Array.from({ length: 20 }, frame).sort((a, b) => a - b);
assert.ok(busy[10] < 16, `a busy frame took ${busy[10]}ms`);
while (interp.Eval('info exists fired') === '0') frame();
interp.Eval('close $f');

// With nothing to do, it doesn't wait around for its time to run out.
const idle = Math.min(...Array.from({ length: 20 }, frame));
assert.ok(idle < 1, `an idle frame took ${idle}ms`);

// From here on there are no more frames, as in a tab that nobody can see.
let turns = 0;
const { _SurfTcl_TakeTurn } = SurfTcl.Module;
SurfTcl.Module._SurfTcl_TakeTurn = () => { turns++; return _SurfTcl_TakeTurn(); };

const { promise: allFired, resolve } = Promise.withResolvers();
const fired = {};
const started = performance.now();
new SurfTcl.BridgedJsFunction('fired', (_, name) => {
  fired[name] = performance.now() - started;
  if (Object.keys(fired).length === 4) resolve();
}, { interps: [interp] });
const onTime = (name, ms) =>
  assert.ok(fired[name] >= ms && fired[name] < ms + 250, `${name} fired after ${fired[name]}ms, not ${ms}ms`);

interp.Eval(`
  proc fired {name} { surftcl::js::call fired $name }
  after 1500 {fired late}
  set c [surftcl::chan open wake]
  fileevent $c readable {read $c; fired channel; after 300 {fired nested}}
`);
setTimeout(() => {
  interp.channel('wake').write('x');
  interp.Eval('after 100 {fired early}');
}, 500);

await allFired;
onTime('channel', 500);
onTime('early', 600);
onTime('nested', 800);
onTime('late', 1500);
assert.ok(turns < 12, `it took ${turns} turns to fire three timers`);

// And with nothing left to wait for, nothing wakes the page.
await new Promise((resolve) => setTimeout(resolve, 200));
turns = 0;
await new Promise((resolve) => setTimeout(resolve, 500));
assert.equal(turns, 0);

console.log(`main loop: ok (${LINES} lines in ${frames} frames)`);
process.exit(0);
