# Tclsh? In *my* web browser?
> It's more likely than you think.

> **This project is called SurfTcl** (formerly *Wacl*). It is a fork of
> Eckhard Lehmann's [`ecky-l/wacl`](https://github.com/ecky-l/wacl) — not
> affiliated with the original; see the attribution below.

> **Work in progress — not for public use yet.** Everything here is
> experimental and subject to change without notice; test at your own risk.
> **© 2026 dther. All rights reserved.** (The forked Wacl sources and the
> bundled Tcl remain under their own licenses — see `LICENSE` and the
> attribution below.)

Today, The average web browser is now magnitudes larger and more complex than the systems Ousterhout devised Tcl for.

Wacl by Eckhard Lehman was a proof of concept that
Tcl's mature and battle-tested codebase was portable to the web,
could be integrated to the web with *new features,*
while being fast and performant using the new (at the time) Wasm compilation target.

It was last updated 9 years ago- but in the Year of Our Lord, 2026,
it *still compiled! Sort of!* The first version of the revival, with the funky
little original demo, is preserved at the tag `v0.0.1-minimal`.

I had to strip out all the extra stuff to make this happen-
the latest `tdom` is no longer patch-compatible,
and I wanted to see the minimum viable product I could build *right now*
 before I go messing with all the levers.

It doesn't have nearly as many features as the original,
but I intend to expand upon it with all the *stuff* that's happened since
Wasm and WebComponents were adopted as web technology standards,
and now that the Web has become more-or-less feature complete.

Watch this space!

## How do I use it?

Put the four files that `make` leaves in `build/` (`surftcl-bootstrap.mjs`,
`surftcl-eval.mjs`, `surftcl.mjs`, `surftcl.wasm`) next to your page:

```html
<script type="module">
  import SurfTcl from "./surftcl-bootstrap.mjs";

  SurfTcl.stdout.onText = (text) => document.body.append(text);

  const interp = new SurfTcl.Interp();
  interp.Eval("puts [clock format [clock seconds]]");

  // Tcl can call the JS functions that you give it, and no others.
  new SurfTcl.BridgedJsFunction("com.example.title",
    (interp, title) => { document.title = title; }, { interps: [interp] });
  interp.Eval("::surftcl::js::call com.example.title {Hello from Tcl}");
</script>
```

`demo/index.html` is a complete example, a Tcl REPL in one file.

## What works?

- The Tcl 9.1 language and its standard library, in as many separate
  interpreters as you like.
- The event loop. `after 5000 {puts "hello"}` does what you'd expect, even in a
  tab that's in the background.
- Stopping a script that won't stop. `while 1 {}` is an error after 10 seconds,
  instead of a frozen tab. `interp.timeLimit = 60_000` gives an interpreter longer.
- Stopping a script before it uses up the memory, which would be the end of every
  interpreter on the page. `SurfTcl.memoryLimit` is 1.75GB unless you lower it.
- Giving Tcl files, as a zip: `SurfTcl.loadZip(bytes, "app")` puts them under
  `//zipfs:/app`. Tcl's own `open` works too, on files that last until the page is
  closed.
- Calling JS from Tcl and Tcl from JS, nested up to 100 deep.
- `surftcl::dom` for driving the page, `surftcl::json` for reading JSON, and
  `surftcl::chan` for passing bytes between the page and a Tcl channel.

A browser tab can't start processes, listen on a socket, or stop and wait, so
neither can Tcl: `exec` and `socket -server` fail, and so does a `vwait` for
something that only the page could supply. Leaving out two exhaustive tables of Unicode
data, Tcl's own test suite has about 80,000 tests. SurfTcl fails about 170 of them
and skips another 6,700; five of the 175 files stop partway. They're listed in
`tests/upstream/known-failures.txt`.

**Mind the memory if your page is meant for phones.** Tcl can have 2GB at the very
most, which all the interpreters share, and a phone may offer far less. By [one
report](https://bugs.webkit.org/show_bug.cgi?id=269777), iOS can only be relied on
for about 300MB. Past that it may close the page, with no error for Tcl to catch.
So that's where SurfTcl puts a warning in the JS console. `SurfTcl.memoryWarning`
moves it, and `Infinity` turns it off.

## How do I build?

- Install Emscripten 7.0.5 and activate it with `source $EMSDK/emsdk_env.sh`.
  - Use a well-known shell like Bash for this. I used `yash` and it doesn't work.
- `make`
- `python3 -m http.server`, and open <http://localhost:8000/demo/>.

`make test` runs the tests under node, and `make test-upstream` runs Tcl's own.
The rest is at the top of the `Makefile`.

## What's next?
An *embeddable* terminal.

Old README below.

---
# wacl

### A Tcl distribution for WebAssembly or Javascript

This is a Tcl distribution for WebAssembly (webassembly.org). It enables Web developers to embed a Tcl interpreter in the browser and integrate Tcl with JavaScript. It enables Tcl developers to use their tools and language of choice to create client side web applications. It enables all developers to reuse a great and (over decades) grown code base of useful packages and scripts, such as Tcllib, to be used in web browsers.

It is an extension of the Emtcl project from Aidan Hobsen, which can be found [here](https://aidanhs.github.io/emtcl/). But Wacl takes things a few steps further: it integrates a fully featured Tcl interpreter into the webpage and adds the following features:

* A main tclsh interpreter and capability to get it via JavaScript
* An event loop to process all Tcl events (timer events, fileevents, custom events)
* Client sockets. The socket -async ... command connects to websocket servers with the binary protocol. The resulting handle can be used to transmit binary data as with normal TCP sockets.
* The Tcl library: modules and packages in the Emscripten virtual filesystem. You can add your own packages!
* Proper initialization via Tcl_Init()
* An extension to call javascript functions from Tcl
* various useful extensions (see below for a list and comments)

The original illustrative dom command has been moved to the "wacl" namespace in the package of same name, which is available right at startup. This package contains also a command ::wacl::jscall to call javascript functions from Tcl which have been registered before via the jswrap() module function.

The code compiles fine with Emscripten 1.37.9 to JavaScript and WebAssembly. The latter is the preferred format: WebAssembly is only half the size of the JavaScript "asm.js" output (~1.4MB vs. 2.9MB) and at least twice as fast! However, that could induce incompatibilities with older browsers, which don't (yet) support WebAssembly.

### Extensions
The following extensions are included in Wacl

* wacl native extension with commands wacl::dom and wacl::jscall
* [tDOM](https://tdom.github.io/) for parsing and creating XML and HTML content
* [json](http://core.tcl.tk/tcllib/doc/tcllib-1-18/embedded/www/tcllib/files/modules/json/json.html) and [json::write](http://core.tcl.tk/tcllib/doc/tcllib-1-18/embedded/www/tcllib/files/modules/json/json_write.html) from tcllib
* [html](http://core.tcl.tk/tcllib/doc/tcllib-1-18/embedded/www/tcllib/files/modules/html/html.html) from tcllib
* [javascript](http://core.tcl.tk/tcllib/doc/tcllib-1-18/embedded/www/tcllib/files/modules/javascript/javascript.html) from tcllib
* [ncgi](http://core.tcl.tk/tcllib/doc/tcllib-1-18/embedded/www/tcllib/files/modules/ncgi/ncgi.html) as dependency for html
* [rl_json](https://github.com/RubyLane/rl_json/) A Tcl_Obj type for efficient JSON parsing and generation

More extensions can easily be included and used. C extensions can be compiled with Emscripten (with USE_TCL_STUBS disabled and statically initialized via waclAppInit()) and Tcl extensions can be included in the library virtual filesystem.

But be aware that including extensions is a tradeoff: for the additional functionality you pay with a larger download size. The really useful tDOM extension for instance increases the Wacl distribution by not less than 400kB, which must be downloaded  to the users client when (s)he wants to run a wacl based application, and this can be painful with lower bandwidth. Thus it is better to limit the number of packages to what is necessary rather than to build a batteries included distribution which contains everything.

### Getting excited
You can try it out [here](https://ecky-l.github.io/wacl/). You can download the precompiled version with the index page to play on your own webpage by downloading the precompiled binary from [here](https://ecky-l.github.io/wacl/releases/wacl.zip). Both of these pages require a recent browser with webassembly support:

* Mozilla Firefox >= 52.0
* Google Chrome >= 57.0
* Microsoft Edge (Windows 10 "Creators" update)
* Opera

### Getting started
Wacl will compile on a Unix/Linux environment with the following tools installed:

* the Emscripten SDK. Installation is documented on its [web page](http://kripken.github.io/emscripten-site/docs/getting_started/downloads.html)
* make, autoconf
* diff, patch (some patches to the original sources must be applied, this is done mostly automatically)

Windows is not supported, but macOS with the appropriate tools from MacPorts will probably work (not tested by myself).

First step is to checkout this repository.This will checkout the files in the current directory. There is a Makefile with the build steps and a README with instructione. The make procedure does merely download the tcl core sources, apply a small patch and configure & build the interpreter to a webassembly plus accompanying .data + .js files. These files can be deployed to the corresponding web source directories. The Emscripten SDK must be on the PATH (i.e. via source $EMSCRIPTEN/emsdk_set_env.sh). Once wacl is built, it can be used in any browser which supports webassembly, also on Windows.  
The build system can be changed to produce javascript instead of webassembly, by simply removing the -s WASM=1 flag from the BCFLAGS variable in the Makefile. This will generate a larger (~2.8MB), yet minified .js output, which is slower at runtime, but compatible with browsers that don't support webassembly.

To build it, you need the emscripten sdk on your path. Then:

    $ make waclprep  # One off prep - tcl-core download, hacks.patch application and autoconf
    $ make config    # create build directory and run emconfigure tcl/unix/configure
    $ make [all]     # create the library and emtcl.js
    $ make install   # copy emtcl.js to ../www/js/

If you want to totally reset all build files in ./tcl/ and start again:

    $ make reset

This removes all changes and untracked files in there, so be careful!

There is a target to recreate the patch, if you changed anything important in tcl/

    $ make patch

It downloads tcl-core (it not already present), extracts it and runs diff between 
it and tcl/. The result is the patch that is applied above via "make tclprep"


