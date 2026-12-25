# Put off, on purpose

Ideas that have been thought about and deliberately not started. Nothing here is
a promise, and nothing here should be built without asking dther first. Fuller
versions of most of them are in the history of `CLAUDE.md`.

## Before the alpha

- **Stopping a runaway script.** `while 1 {}` freezes the tab. Tcl can interrupt
  itself with a time limit (`Tcl_LimitSetTime`), checked between commands, which
  turns the freeze into an error. It should trip before the browser's own "page
  unresponsive" dialog, at around 10 to 15 seconds. More in `event-loop.md`.
- **Events on plain files.** The notifier ignores file descriptors, so a
  `fileevent` on an ordinary file never fires, and `fcopy -command` from one
  never finishes. On a desktop such a file always counts as ready.

## Packaging

- **One zip for desktop and web.** Mount an `app.zip` and run its `main.tcl`, as
  a desktop Tcl does with a zip appended to it. An app that works in `wish`
  should work here unchanged.
- **`surftcl::mount URL MOUNTPOINT`** is the whole of the planned interface for
  getting packages. No registry, no resolver, no lock files: if you don't use
  it, you shouldn't pay for it, and a package manager hides costs.
- **tcllib as one zip per module**, on the GitHub releases page. The page is the
  index.
- **JS inside a package** is run with `eval`, which a strict Content Security
  Policy forbids. ES6 modules would be allowed, but can't live inside a zip.

## The bridge

- **`surftcl::pledge`**, after OpenBSD's: name the packages you'll use, which
  loads them and then seals `eval` for good.
- **`errorInfo` across the bridge.** Carry JS stack traces into Tcl's, and keep
  Tcl's intact through a nested call.
- **Writing JSON.** Tcl can't tell the string `"true"` from the boolean, so this
  needs typed commands, as rl_json has. `surftcl::json` only reads for now.

## After the alpha

- **Suspending a script**, so that `gets stdin` can wait. That takes JSPI in
  every browser. Asyncify was tried and removed; `event-loop.md` says why.
- **A Promise-shaped `Eval`**, wrapping coroutines, once people have used what's
  there.
- **A worker mode**, where Tcl can block without freezing the page.

## Extensions

- **An SDL canvas**, written as an ordinary desktop Tcl extension first and then
  compiled for the web. It's what games need, and the playground's next step.
- **tDOM.** Mostly renaming for Tcl 9. The old wacl used it to parse HTML
  strings, not to touch the page.
- **C extensions as wasm side modules.** They would have to be compiled for one
  particular SurfTcl, as desktop ones are for one Tcl.

## The terminal

- **A WebSocket transport**, so that it can front a remote `tclsh`.
  `SurfTclTerminal` was shaped with this in mind.
- **Key events, up as well as down, as a Tcl channel**, in place of emulating a
  terminal's raw mode.
