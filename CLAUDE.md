# CLAUDE.md

SurfTcl is Tcl 9.1 compiled to WebAssembly with Emscripten, and shipped as an
ES6 module. It began as Eckhard Lehmann's `ecky-l/wacl` (Tcl 8.6); dther
revived it. The goal right now is a public alpha: a small interpreter with a
simple API that experienced Tcl developers can try out.

## Layout

    src/      C: the bridge, channels, notifier, and main()
    js/       surftcl-bootstrap.mjs, the module a page imports, and
              surftcl-eval.mjs, the optional grant of `eval`
    tcl/      Tcl loaded into every interpreter (init.tcl), and packages
    demo/     the site: a REPL, a DOM playground, and the browser test runner
    tests/    our suites; tests/upstream/ runs Tcl's own
    docs/     event-loop.md (how and why), roadmap.md (what's been put off)
    vendor/   Tcl's source, downloaded by make      (ignored by git)
    build/    everything make produces               (ignored by git)

## Commands

Source `emsdk_env.sh` first. Emscripten 7.0.5 is the version we test with. If
it's missing, clone `emscripten-core/emsdk` and install that.

    make                  build/ (about 40 seconds from nothing)
    make test             our suites under node, then what they can't test
    make test-upstream    Tcl's own suite, compared with known-failures.txt
    make surftcl-demo     copy the site into ../surftcl-demo

`make test` skips the DOM suite, which needs a real `document`. For that, serve
the repository root and open `/demo/tests/`. That page is the authority: a
change isn't tested until it passes there.

The site is published from a separate repo, `surftcl-demo`. The GitHub repo is
still named `dther/wacl`; renaming it is up to dther.

## How it fits together

A page makes interpreters, and grants each one the JS functions it may call:

    import SurfTcl from "./surftcl-bootstrap.mjs";
    const interp = new SurfTcl.Interp();
    new SurfTcl.BridgedJsFunction("com.example.greet",
        (interp, name) => `hello, ${name}`, { interps: [interp] });
    interp.Eval("::surftcl::js::call com.example.greet world");

The class comments in `surftcl-bootstrap.mjs` are the API documentation.

- **Interpreters share nothing** except stdio and the file system. There is no
  main interpreter, so nothing in C may assume one. One made by Tcl's `interp create`
  can't reach JS unless its parent lends it something with `interp alias`.
- **Tcl can give up a grant but never obtain one.** The intended shape of an app
  is bootstrap-then-seal: grant `eval`, load the packages that install JS, then
  revoke it before anything untrusted runs. `tcl/dom/` works like this.
- **The browser owns the event loop.** The notifier never waits, so a `vwait`
  for something only the page could supply is an immediate error. Tcl gets a
  turn once a frame, of about 5 ms. A hidden tab has no frames, so there Tcl
  gets one when its next timer is due. See `docs/event-loop.md`.
- **A script that holds up the page is stopped** after `interp.timeLimit`, which
  is 10 seconds by default (`src/surftclLimit.c`). The test runners turn it off.
- **So is one that uses too much memory**, past `SurfTcl.memoryLimit`. That's for
  the whole page, since interpreters share a heap. Running out is fatal, so the
  default leaves 256MB of Tcl's 2GB to stop in. A string that keeps doubling can
  use that up between two checks, and each stop leaves a little less.
- **stdin, stdout and stderr are channels owned by the page**, the same kind that
  `surftcl::chan open` makes (`src/surftclChan.c`). Emscripten's devices can't
  tell "nothing yet" from end-of-file.
- **Tcl's library is a zip** inside the wasm, mounted with zipfs. So is `tcl/`.
  A page gives Tcl files the same way, with `SurfTcl.loadZip`. Emscripten's `FS`
  isn't exported, on purpose: its functions change between releases.

## Rules for the bridge

- **Never pass a string through Emscripten's `cwrap` or `ccall`.** They put it
  on the wasm stack, and one larger than the stack corrupts memory. Only
  integers cross; strings travel as Tcl_Objs (`withTclObj`, `tclObjToString`).
- **`Module.HEAPU8` goes stale** whenever wasm memory grows. Read it again after
  any call that could allocate.
- **Nothing may throw through C.** An exception that crosses wasm frames
  abandons Tcl's stack, and the runtime is dead from then on. JS called from C
  catches everything, except when the runtime is dead already (`fatal`).
- **Anything new called as `Module._Name` goes in `EXPORTS`** in the Makefile.
- **`main()` runs in a fixed order**: `TCL_LIBRARY`, then `Tcl_FindExecutable`,
  then mounting the zips, and only then any interpreter.

## Tests

- The suites use tcltest. `tests/all.tcl` sources them all into one
  interpreter, because a child wouldn't have the grants. So no `cleanupTests`
  in a `.test` file: it would reset the count.
- A test with `-returnCodes error` also needs a `-result`, or it is compared
  with the empty string.
- `make test-upstream` fails on anything that isn't in
  `tests/upstream/known-failures.txt`. Look at why before adding to that list
  with `--update`: one that looked inevitable, a crash in the
  regexp compiler, was a build setting.

## Changing Tcl

Avoid patching Tcl. In order of preference: a configure flag (the Makefile has
three, each explained there), then replacing the thing from `src/` (as the
notifier does), then a patch, as a named file in `patches/` with its reason at
the top. There are none at the moment. If it's needed, it's needed.

## Style

- Plain HTML, CSS and JS. No frameworks, no bundlers, and no minified files
  except as build output.
- Each file should read as a self-contained example. Comment only where the
  *why* isn't obvious, and don't narrate changes.
- Don't add to the JS glue until it's absolutely necessary.
- The terminal is not a VT100. It understands colour codes and drops the rest.
- SurfTcl has no package manager and won't get one. The page names what it
  wants, so that the cost is visible.
- `TODO(dther)`, `FIXME(dther)` and `DEFER(topic)` are dther's notes to
  themself. Remove one when it's resolved, move it with its code, and don't
  write new ones. DEFER means "not in this refactor".
- `SURFTCL_VERSION` in `src/surftcl.h` is the only copy of the version. Tcl's
  numbering: `0.1a1` is an alpha.

## Git

Work on the branch the session names, never `master`. Commit and push each
working unit. No pull request unless asked. Keep the credit to `ecky-l/wacl`.
