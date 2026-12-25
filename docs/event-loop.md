# Event-loop integration

Status: **the browser owns and pumps the loop.** Tcl runs as a
cooperative guest of the JS event loop: a custom notifier that never
blocks, and a turn for Tcl once a frame, or on a timeout when there are
no frames. That is the whole current mechanism.

The Asyncify tier that used to be documented here — the
`::surftcl::js::yield` primitive, `interp.EvalAsync`, the JS-driven
`SurfTcl_ServiceEvents` pump, the pure-Tcl `update` wrapper — was built,
proven against its milestones, and then **removed**. The retrospective
below records why, and which findings carry over to the JSPI revisit,
so we resume cleanly rather than re-derive.

## Current mechanics (what's in the tree)

Three files:

- **`src/surftclNotifier.c`** — installs, via `Tcl_SetNotifier` at the
  top of `main` (no Tcl-source patch), a notifier that refuses to
  block. Most events don't need it: surftcl channels put their
  readability on Tcl's generic event queue with `Tcl_QueueEvent`
  (reflected `chan postevent` does the same) and `after` timers live on
  Tcl's own timer queue — both drained by `Tcl_DoOneEvent` regardless of
  the platform notifier. What it does look after is anything with a file
  descriptor, by asking `poll()` whenever Tcl looks for work. As on a
  desktop, an ordinary file is always ready.
- **`src/surftclAppInit.c`** — `SurfTcl_TakeTurn` runs
  `Tcl_DoOneEvent(TCL_DONT_WAIT|TCL_ALL_EVENTS)` until there is nothing
  left to do, or for 5 ms, whichever is sooner. The limit is there because
  a `fileevent` on an ordinary file means the queue is never empty. It
  can't interrupt an event: one slow handler still holds up the page. All
  interpreters share this one queue. It returns how long until Tcl's next
  timer, which the notifier learns by offering to wait: Tcl answers with
  how long for.
- **`js/surftcl-bootstrap.mjs`** — `takeTurn` calls that on every
  requestAnimationFrame tick, and sets a timeout for the time it returned.
  Anything else that enters Tcl from JS (an `Eval`, a channel write) asks
  for a turn within 100 ms, since it may have scheduled something. While
  there are frames they always come first, and the timeouts never fire.
  Emscripten's own main loop has only one or the other.

What this gives, concretely:

- `after 1000 {puts hi}` fires on time with no page-side pump call.
- **Timers carry on in a hidden tab**, which draws no frames. They are as
  punctual as the browser lets a page's timeouts be. That's within about a
  second at first. Once a tab has been hidden for five minutes, Chrome runs
  a timer that keeps rescheduling itself about once a minute, and that
  holds back Tcl's other timers too, because they share the one timeout. A
  lone `after` is still within a second. When Tcl is waiting for nothing,
  it doesn't wake the page at all.
- A `fileevent readable` on a reflected channel fires once the
  readable event is posted and the queue is pumped (by Tcl's next turn,
  or synchronously by its own `update`).
- JS↔Tcl re-entrancy is synchronous and unrestricted, up to 100 levels
  deep; the pump dispatches handlers via Tcl's own machinery.
- **Blocking waits fail fast and honestly.** `vwait` on a JS-gated
  event raises `TCL EVENT NO_SOURCES` ("would wait forever")
  immediately instead of hanging the tab. That is the correct answer on
  the main thread: you cannot vwait on an event that only the JS loop —
  which this very call would be blocking — could ever produce.

### The lesson baked into the notifier (learned the hard way)

`waitForEventProc` must return **-1** when asked to block indefinitely
(`timePtr == NULL`), not 0. Returning 0 means "timed out, nothing
happened," which a blocking `Tcl_DoOneEvent` reads as "try again" — an
infinite busy-spin that hangs the page. -1 is the notifier's "can't
wait, would deadlock" signal (the stock select notifier returns it for
the no-fds/no-timeout case, tclSelectNotfy.c); it's what makes `vwait`
fail fast. For a finite timeout (a poll, e.g. `TCL_DONT_WAIT` handing
down a zero `Tcl_Time`), 0 is correct: we polled, and that's all.

The same spin is waiting in the file handlers. A file that is always ready
must not count as something happening while its last event is still queued,
or a wait that ignores file events never gives up (`fileevent-2.2`).

### The idiom

On the main thread, Tcl adopts JS's "register interest, return"
discipline: **callback / fileevent-driven** code, mirroring JS itself.
`vwait` stays valid only for waits a single synchronous drain can
satisfy from Tcl's own queue.

For blocking-*feel* control flow, the intended idiom is **coroutines
scheduled as events** — a `coroutine` that parks itself with
`after 0 [info coroutine]`-style continuations gives sequential-looking
code without suspending the wasm stack, using nothing but the Tcl event
loop. At some point this gets wrapped in something Promise-shaped on the
JS side ("run this, resolve with the result"), but not before real
developers have tried SurfTcl — the API doesn't get locked in early.

## What the Tcl source actually says

Reading `tcl/unix/tclSelectNotfy.c` + `generic/tclNotify.c` directly:

- **The notifier thread is woken by a self-pipe, not signals.** The
  `triggerPipe` (a real pipe fd) is what the notifier thread `select()`s
  on alongside registered fds; `Tcl_AlertNotifier` and friends wake it
  by `write()`ing that pipe. (An earlier claim here that "Tcl 9's
  notifier uses `pthread_kill` to wake the notifier thread" was wrong.)
- **`pthread_kill` is only on the async-signal path.**
  `TclAsyncNotifier` uses it to *re-route an OS signal* to the notifier
  thread for Tcl's async/trap machinery. wasm has no signals, so that
  code never runs, but it does have to link. Older Emscriptens had no
  `pthread_kill` outside of a `-pthread` build, which is why SurfTcl used
  to set `TCL_THREADS=0`. By 7.0.5 there is a stub, and Tcl 9.1 no longer
  compiles with `TCL_THREADS=0`, so the build leaves threads on and Tcl
  unpatched. Nothing starts one: creating a thread fails.
- **The notifier is fully overridable without patching Tcl.**
  `Tcl_SetNotifier(Tcl_NotifierProcs *)` swaps all eight procs. The
  generic event-service layer above it — `Tcl_DoOneEvent(flags)`,
  `Tcl_ServiceAll()`, `Tcl_SetServiceMode()` — is platform-independent.
  Relevant flags: `TCL_DONT_WAIT`, `TCL_ALL_EVENTS`, and the per-source
  `TCL_{FILE,TIMER,IDLE}_EVENTS`.

### Channels as the universal carrier

Wire **just the channels** and let the bytestream be the abstraction
everything else rides on. Application event channels are in-memory byte
buffers exposed as `surftcl::chan` channels — a C channel type
(`src/surftclChan.c`), **no Emscripten pipes**: JS appends bytes
(`interp.channel(NAME).write(...)`), the C side queues the
readable notification (`Tcl_QueueEvent` → `Tcl_NotifyChannel`), and the
next pump fires the `fileevent`. DOM events, fetch responses, WebSocket
frames, gamepad polls — all can dispatch into Tcl as bytes on a
channel, and Tcl can `fileevent`, buffer, and reconfigure them because
they're just strings. (The first cut was a scripted reflected channel
plus `chan postevent`; it moved to C on the chan-rework pass, which
also made the byte path pointer+length clean.)

**stdin, stdout and stderr are these too**, installed via
`Tcl_SetStdChannel` before Tcl acquires any of its own. The Emscripten fd
devices are never-blocking, and their only "no data" signal reads as EOF;
as a surftcl channel, `chan eof stdin` is honest and `fileevent readable
stdin` fires like any other channel event. For output, the devices hand
over one byte at a time, and JS had to work out where the characters and
the lines were. A channel hands over whatever Tcl flushed.

## The Asyncify era — built, proven, removed (retrospective)

What existed at the peak (all deleted from the tree now):

- `::surftcl::js::yield` → `SurfTcl_Yield` → `emscripten_sleep(0)` under
  `-sASYNCIFY`, behind a one-suspension guard (`SURFTCL YIELD NESTED`).
- `interp.EvalAsync(script)` — Promise-returning top-level entry
  (`ccall {async:true}`); sync `Eval` kept alongside for re-entrant
  paths.
- `SurfTcl_ServiceEvents` — the explicit JS-driven pump (superseded by
  `emscripten_set_main_loop`, and that by `SurfTcl_TakeTurn`).
- The pure-Tcl `update` wrapper (`rename update; proc update {…}
  {OLD::update; js::yield}`) as the "let the substrate breathe" idiom.
- A dedicated node harness (`tests/run-async.mjs`) that drove all of it,
  including interp-limit preemption and `interp cancel -unwind` halts.

The spike milestones all passed — transparent yield+resume, re-entry
during a suspension (the segmented exec stack kept the parked operands
valid), and the nested-yield guard. Measured cost: 4.15 MB vs 2.82 MB
wasm (~1.47×).

**Why it was removed anyway** (dther, after two weeks wrangling notifier
and FIFO semantics, including segfaults in the rendering thread):

- **Asyncify's global state is touched on *every* ccall entry**,
  asynchronous or not. A JS→C call made while another stack is
  suspended can silently clobber the suspended stack's bookkeeping —
  meaning any JS call into the C side is potentially *retroactively*
  unsafe, in a way that can't be detected or fenced locally. The
  one-suspension guard protected against nested *yields*, but not
  against this.
- The yield semantics ("suspending an evaluation while JS runs and
  re-enters Tcl") were judged too complex and too difficult to explain
  for too small a benefit, against the current goal of a small
  interpreter with a simple API to put in front of experienced Tcl
  developers.
- The size/complexity tax bought little that `coroutine` + the Tcl
  event loop can't express.

The browser has no native "safely call C without affecting another
suspended call" primitive yet. **JSPI** is that primitive — per-call
suspender objects instead of one global unwind state — and it becomes
the reason to revisit, once it's baseline across browsers (est. another
year; Chromium ships it, Firefox is behind a flag, Safari in progress
under Interop 2026). The revisit happens **after** the first public
alpha; no API gets locked in before real developers have tried SurfTcl.

### Findings that carry over to the JSPI revisit

Verified against `tclExecute.c` during the spike; mechanism-independent:

- **A single suspension with re-entrant evals that complete is safe.**
  Tcl's execution stack is segmented (`GrowEvaluationStack` adds a new
  `ExecStack` and retains the old; a nested allocation never moves or
  frees the parked evaluation's operands), so a re-entrant `Eval`
  during a suspension is just a temporally-stretched nested command —
  `numLevels`, the `CallFrame` chain, and the operand stack all balance
  and restore.
- **The one real hazard is overlapping suspensions** — a re-entrant
  eval that *itself* suspends, so resume order can violate the stack's
  LIFO discipline. `tclExecute.c:1034` panics ("Stack after current is
  in use") on exactly that. The guard is a single flag, not a wall:
  refuse to suspend while another evaluation is already suspended
  ("defer with `after`").
- **JS-entry `SurfTcl_EvalObj` forces `TCL_EVAL_GLOBAL`** so a re-entrant
  eval during a suspension doesn't inherit the parked proc's locals.
  This survives in `src/surftcl.c` today — it's correct regardless
  (a JS-initiated evaluation is a fresh top-level call), and it's
  already in place for the JSPI era.
- The `update`-wrapper integration layer is pure Tcl (six lines); what
  it can't conjure is the suspension primitive itself — that is
  irreducibly C + stack-switching. Nested yields become trivially
  reachable the moment the wrapper exists, so the one-suspension guard
  is load-bearing from day one.
- A suspension-capable `interp.Eval` is necessarily async
  (Promise-returning); rewiring the Eval-driven pages is the same work
  as going async. Keeping a sync `Eval` alongside remained necessary —
  re-entrant bridge calls must hand a string back synchronously.

## Runaway loops: the time limit

A Tcl loop that never returns to the browser (`while 1 {puts lol}`)
freezes the whole tab: the single thread is held, the JS loop can't
turn. This is the inherent cost of cooperative scheduling. A JS watchdog
can't catch it, because its timer is frozen by the loop it would watch.

But Tcl can stop *itself*. It checks an interpreter's limits as it runs,
and `src/surftclLimit.c` gives every interpreter a time limit with a
handler that asks JS whether the time is up. If so, the script unwinds
with a `TCL LIMIT TIME` error that it can't `catch`, and the interpreter
is fine again for the next one. From an `Eval` the page gets a
`TclException`; in an event it goes to `interp bgerror`, like any other
error there.

- **`interp.timeLimit`** is how long one call into that interpreter may
  hold up the page, in ms. It's 10 seconds unless the page says otherwise,
  and `Infinity` turns it off. Tcl's own child interpreters go by their
  parent's.
- **Each call into Tcl has its own clock**, one inside another. If one
  interpreter spends 30 seconds of its 60 and then something calls a
  second one, that one still gets all of its 10.
- **Time spent in JS counts**, or `while 1 {js::call ...}` would run for
  far too long. A single stretch of more than a second doesn't: that's
  somebody reading an `alert()`, or a breakpoint.
- **It works between commands**, not inside one. `after 60000` with no
  script, or a regexp that takes a minute, runs to its end first. Tcl
  asks once every 50 commands or so, which means that a loop of slow ones
  overruns. After a `js::call` it always asks.
- **`vwait` on a timer** keeps the page waiting too, and gives up when
  the time is up. That error is the usual "would wait forever".
- **A limit set by a script** on a child, with `interp limit`, replaces
  this one, and `interp limit` reports ours as 0 seconds.

The obvious design is the wrong one: giving the interpreter a deadline
with `Tcl_LimitSetTime` before each `Eval`. `interp create` copies its
parent's deadline into the child, which then stops working for good as
soon as that has passed.

The other fix once planned, a throttled implicit yield on stdout/stderr
writes, needed the yield primitive, and is off the table until the JSPI
tier. So are the fancier variants proven in the Asyncify era: a limit
handler that yields and re-arms to keep a long command alive, and `interp
cancel -unwind` as an uncatchable halt pseudo-signal. They're in
`tests/run-async.mjs`, in the git history.

## Deferred (worker mode + shared state)

- **Worker mode**, when clean separation is the goal: Tcl on a Web
  Worker with an `Atomics.wait`/`Atomics.notify` notifier so it can
  block honestly without freezing the UI. Needs `SharedArrayBuffer`,
  hence cross-origin isolation (COOP/COEP). A worker has no DOM and no
  main-thread graphics/audio/input surface — fine for CRUD/Tk, fatal
  for the games surface (sound, WebGL, gamepad — the
  SDL3-through-Emscripten stack lives on the main thread), which is why
  main-thread integration is primary: Tk is the floor, not the ceiling.
  Worker is chosen at boot, not migrated to.
- **`tsv` analogue** (Tcl Thread shared values): maps onto
  `SharedArrayBuffer` + `Atomics`-based locking. Worker-mode concern;
  later.

## Design notes kept for the async revisit

- **Unhandled-exception callback.** Unhandled Tcl errors currently go
  to stderr — REPL-correct, app-wrong. Add an explicit JS-side sink for
  unhandled Tcl exceptions alongside `surftcl.onError`/`supportURL`.
  Wiring only.

- **Conditional call-stack stash across a suspension (dther's idea).**
  Blanket save/restore of interp state around a nested call was
  rejected because it wipes a propagated error's trace. The refinement:
  stash errorInfo/errorCode *before* a suspension, and restore it
  **only if the suspension resumes cleanly** — if a JS-side exception
  happens *during* it you want the full stack; if you simply came back,
  the foreground command's stack shouldn't be polluted by the
  background churn that ran meanwhile. This unifies with Tcl's existing
  **bgerror**: background evals during a suspension are conceptually
  `after`/`fileevent` callbacks, whose errors already route to the
  background-error handler rather than the foreground script. `bgerror`
  is the right home because it is **not silent** — the REPL prints the
  trace, Tk alerts on every failure — the correct middle ground between
  swallowing an error and treating every exception as a panic that
  unspools the interpreter. (The cautionary tale is Ariane 5 Flight
  501: the fault wasn't the overflow, it was *exception ⇒ panic ⇒ tear
  everything down*.) The part still to design: the mechanism by which
  an exception during the suspension surfaces to the *suspending*
  command rather than silently going to bgerror.
