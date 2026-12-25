#!/usr/bin/env node
// Tests what Tcl does with its turn, once a frame. The suites can't: a script
// that is running keeps the browser from drawing a frame at all. So this runs
// under node, which has no frames, and hands them out one at a time.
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

console.log(`main loop: ok (${LINES} lines in ${frames} frames)`);
process.exit(0);
