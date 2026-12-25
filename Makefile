# SurfTcl build — Tcl 9 in the browser.
#
# Targets that matter:
#   make tcl          download and unpack Tcl 9 source under ./tcl/
#   make minimal      build surftcl.mjs + surftcl.wasm and copy them (with
#                     js/surftcl-bootstrap.mjs) into wacl-minimal-demo/
#   make surftcl-demo build the wasm, then copy the demo site (pages, wasm,
#                     packages, tests) into the surftcl-demo repo
#   make packages     build the per-package release zips under ext/build/
#   make test         build the wasm + zips, then run the tcltest suites
#   make clean        remove build artefacts but keep ./tcl/
#   make distclean    also remove ./tcl/
#   make fullclean    remove the Tcl source tar, too
#
# The extensions/all/install/package targets that were here for the
# 8.6 era (with tdom + rl_json + tcllib) are gone for now; they'll
# come back once tdom has been re-patched against Tcl 9 and the
# extension story has been thought through. See CLAUDE.md.

TCLVERSION ?= 9.1.0
TCLSERIES   = 9.1
TCLSRC      = tcl$(TCLVERSION)-src.tar.gz
TCLURL      = https://prdownloads.sourceforge.net/tcl/$(TCLSRC)

BCFLAGS ?= -Oz -g2 -s WASM=1
#BCFLAGS ?= -O0 -g4 -s WASM=1

# The generated GitHub Pages site lives in its own repo (dther/surftcl-demo),
# rebuilt from this tree by `make surftcl-demo`. Default to a sibling checkout.
DEMOREPO ?= ../surftcl-demo

WASMFLAGS_MINIMAL = \
    $(BCFLAGS) \
    -s MODULARIZE \
    -s EXPORT_ES6 \
    -s EXPORT_NAME=createSurfTcl \
    -s FORCE_FILESYSTEM=1 \
    -s ALLOW_TABLE_GROWTH=1 \
    -s ALLOW_MEMORY_GROWTH=1 \
    -s EXPORTED_RUNTIME_METHODS=cwrap,ccall,FS,addFunction,removeFunction,getValue,UTF8ToString,HEAPU8 \
    --embed-file vendor/tcl/unix/libtcl$(TCLVERSION).zip@/lib/tcl.zip
# FIXME(dther) we should embed a second file here, `/lib/surftcl.zip`, that holds our initialisation tcl
#   --embed-file surftcl.zip@/lib/surftcl.zip

SURFTCLEXPORTS = \
    -s EXPORTED_FUNCTIONS="\
        _main,\
        _SurfTcl_GetInterp,\
        _SurfTcl_Eval,\
        _SurfTcl_GetStringResult,\
        _SurfTcl_RegisterJsFn,\
        _SurfTcl_RevokeJsFn,\
        _SurfTcl_SetJsResultString,\
        _SurfTcl_AppendJsErrorCodeElement,\
        _SurfTcl_Panic,\
        _SurfTcl_ChanWrite,\
        _SurfTcl_ChanCloseFromJs,\
        _SurfTcl_ChanExists,\
        _SurfTcl_ChanNames,\
        _SurfTcl_InitJsStringObj,\
        _SurfTcl_GetJsStringObjRep,\
        _SurfTcl_ReleaseJsStringObj,\
        _SurfTcl_EvalObj,\
        _SurfTcl_GetReturnOptions,\
        _SurfTcl_GetErrorCode,\
        _SurfTcl_GetErrorInfo,\
        _SurfTcl_ReleaseReturnOptions,\
        _malloc,\
        _free\
    "

SURFTCLCC = \
    -I vendor/tcl/unix -I vendor/tcl/generic -I vendor/tcl/libtommath -I opt $(BCFLAGS) \
    -DSTATIC_BUILD=1 -DBUILD_tcl

.PHONY: minimal surftcl-demo packages test clean distclean fullclean

default: minimal

# The package pipeline lives in ext/. The headless suite loads packages
# from the zips it produces, and reads the wasm the same build emits into
# wacl-minimal-demo/ — now that the wasm isn't committed, `test` builds it.
packages:
	$(MAKE) -C ext

# `env node`, not bare node: emsdk_env.sh puts the emsdk root — which
# contains a *directory* named node/ — first in PATH, and make's own
# fast-path exec stops there with EACCES instead of continuing the
# search the way a shell (or env) does.
test: minimal packages
	env node tests/run-headless.mjs
	env node tests/panic-smoke.mjs

vendor/tcl:
	wget -nc $(TCLURL)
	mkdir -p vendor/tcl
	tar -C vendor/tcl --strip-components=1 -xf $(TCLSRC)

# Tcl builds from an unmodified source tree; configure is told two things it
# can't work out for itself when cross-compiling:
#
#   CFLAGS          Tcl falls back to its bundled zlib, but only adds the
#                   include path to zlib's own objects, not to tclZlib.c etc.
#   ac_cv_header_*  Emscripten ships sys/epoll.h without the rest of what the
#                   epoll notifier needs, so steer Tcl to select(). Neither
#                   ever runs: opt/ replaces the notifier at boot.
vendor/tcl/unix/Makefile: vendor/tcl
	cd vendor/tcl/unix && \
	    ac_cv_header_sys_epoll_h=no \
	    CFLAGS="-I$(CURDIR)/vendor/tcl/compat/zlib" \
	    emconfigure ./configure --disable-load --disable-shared

vendor/tcl/unix/libtcl$(TCLSERIES).a: vendor/tcl/unix/Makefile
	cd vendor/tcl/unix && emmake $(MAKE) libtcl$(TCLSERIES).a libtcl$(TCLVERSION).zip

# FIXME(dther) put all our necessary Tcl init scripts in the directory named `surftcl/...`?
#surftcl.zip: surftcl/init.tcl
#	zip... it... up...?

# Order-only: the opt/ compiles include headers from the Tcl source tree,
# so on a cold build the tree must be unpacked and configured first. Order-
# only because a re-download/re-configure shouldn't force .o rebuilds.
surftcl.o surftclAppInit.o surftclNotifier.o surftclChan.o: | vendor/tcl/unix/Makefile

surftcl.o: opt/surftcl.c
	emcc $(SURFTCLCC) -c $^ -o $@

surftclAppInit.o: opt/surftclAppInit.c
	emcc $(SURFTCLCC) -c $^ -o $@

surftclNotifier.o: opt/surftclNotifier.c
	emcc $(SURFTCLCC) -c $^ -o $@

surftclChan.o: opt/surftclChan.c
	emcc $(SURFTCLCC) -c $^ -o $@

surftcl.mjs: surftcl.o surftclAppInit.o surftclNotifier.o surftclChan.o vendor/tcl/unix/libtcl$(TCLSERIES).a
	emcc $(WASMFLAGS_MINIMAL) $(SURFTCLEXPORTS) \
	    $^ -o $@

surftcl.wasm: surftcl.mjs

minimal: surftcl.mjs surftcl.wasm js/surftcl-bootstrap.mjs
	cp $^ wacl-minimal-demo/

# Generate the surftcl-demo repo (the GitHub Pages site) from this tree: the
# demo pages, the freshly built wasm, and the package and test files the pages
# fetch at boot. The layout mirrors this tree so the pages' relative fetches
# resolve unchanged; a root index.html redirects to wacl-minimal-demo/. The
# repo is a rebuilt artifact — regenerate and commit it on every change,
# keeping the wasm out of source-tree history. DEMOREPO is the demo checkout.
surftcl-demo: minimal
	mkdir -p $(DEMOREPO)/wacl-minimal-demo/playground \
	         $(DEMOREPO)/wacl-minimal-demo/tests $(DEMOREPO)/tests
	cp wacl-minimal-demo/index.html            $(DEMOREPO)/wacl-minimal-demo/
	cp wacl-minimal-demo/playground/index.html $(DEMOREPO)/wacl-minimal-demo/playground/
	cp wacl-minimal-demo/tests/index.html      $(DEMOREPO)/wacl-minimal-demo/tests/
	cp surftcl.mjs surftcl.wasm js/surftcl-bootstrap.mjs $(DEMOREPO)/wacl-minimal-demo/
	rm -rf $(DEMOREPO)/packages && cp -R packages $(DEMOREPO)/packages
	cp tests/all.tcl tests/wacl-*.test         $(DEMOREPO)/tests/
	printf '%s\n' \
	    '<!doctype html>' \
	    '<html lang="en">' \
	    '<head>' \
	    '<meta charset="utf-8">' \
	    '<title>SurfTcl — Tcl in the browser</title>' \
	    '<meta http-equiv="refresh" content="0; url=wacl-minimal-demo/">' \
	    '<link rel="canonical" href="wacl-minimal-demo/">' \
	    '</head>' \
	    '<body>' \
	    '<p><a href="wacl-minimal-demo/">SurfTcl demo →</a></p>' \
	    '</body>' \
	    '</html>' > $(DEMOREPO)/index.html

clean:
	rm -f *.o surftcl.mjs surftcl.wasm \
	    wacl-minimal-demo/surftcl.mjs wacl-minimal-demo/surftcl.wasm \
	    wacl-minimal-demo/surftcl-bootstrap.mjs
	if [ -e vendor/tcl/unix/Makefile ] ; then cd vendor/tcl/unix && make clean ; fi

# We don't ever change the Tcl source tarball directly,
# so preserve it by default to save bandwidth.
distclean: clean
	rm -rf vendor/tcl

fullclean: distclean
	rm -f $(TCLSRC)
