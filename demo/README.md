# SurfTcl demo

> a hack by dther

WE'RE BRINGING TCL TO THE WEB, BABY.

- `index.html` — a Tcl REPL, and the reference for how a page uses SurfTcl.
- `playground/` — driving the DOM from Tcl.
- `tests/` — the test suites, run in your browser.

The pages load `../build/surftcl-bootstrap.mjs`, so run `make`, serve the
repository root (`python3 -m http.server`), and open `/demo/`.
