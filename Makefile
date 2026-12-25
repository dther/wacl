# SurfTcl build — Tcl in the browser. Needs Emscripten on the PATH.
#
#   make                build/surftcl-bootstrap.mjs, the module pages import,
#                       with the files it needs beside it
#   make test           build, then run the test suites under node
#   make test-upstream  run Tcl's own test suite against SurfTcl, and compare
#                       with the failures we know about
#   make packages       zip each package under tcl/ for release
#   make surftcl-demo   copy the demo site into the surftcl-demo repo
#   make clean          remove everything built, keep the unpacked Tcl source
#   make distclean      remove the Tcl source too, keep its tarball
#   make fullclean      remove the tarball as well

TCLVERSION ?= 9.1.0
TCLSERIES   = $(basename $(TCLVERSION))
TCL         = vendor/tcl$(TCLVERSION)
TCLTAR      = $(TCL)-src.tar.gz
TCLURL      = https://prdownloads.sourceforge.net/tcl/$(notdir $(TCLTAR))
LIBTCL      = $(TCL)/unix/libtcl$(TCLSERIES).a
TCLZIP      = $(TCL)/unix/libtcl$(TCLVERSION).zip

# The GitHub Pages site is a separate repo, regenerated from this one.
DEMOREPO ?= ../surftcl-demo

OPTIMIZE ?= -Oz -g2

CFLAGS_SURFTCL = $(OPTIMIZE) -DSTATIC_BUILD=1 -DBUILD_tcl -Isrc \
    -I$(TCL)/unix -I$(TCL)/generic -I$(TCL)/libtommath

# The stack has to outlast Tcl's nesting limit, or runaway recursion overwrites
# memory instead of being an error. Emscripten's default of 64KB is good for 55
# nested variable traces. The --wraps are explained in src/surftclLimit.c.
LDFLAGS_SURFTCL = $(OPTIMIZE) \
    -Wl,--wrap=Tcl_CreateInterp -Wl,--wrap=emscripten_resize_heap \
    -s STACK_SIZE=5MB \
    -s MODULARIZE -s EXPORT_ES6 -s EXPORT_NAME=createSurfTcl \
    -s FORCE_FILESYSTEM=1 \
    -s ALLOW_MEMORY_GROWTH=1 \
    -s EXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString \
    -s EXPORTED_FUNCTIONS=$(subst $(space),$(comma),$(strip $(EXPORTS)))

EMBED = --embed-file $(TCLZIP)@/lib/tcl.zip \
    --embed-file build/surftcl.zip@/lib/surftcl.zip

# What js/surftcl-bootstrap.mjs calls as Module._<name>. Tcl's own C API can be
# listed here too, where a function takes and returns nothing but integers.
EXPORTS = _main \
    _SurfTcl_InitJsStringObj _SurfTcl_GetObjRep _SurfTcl_GetObjLength \
    _SurfTcl_ReleaseObj _SurfTcl_GetDictValue \
    _SurfTcl_AppInit _SurfTcl_EvalObj _SurfTcl_GetVersion _SurfTcl_Panic \
    _SurfTcl_OpenStdChan _SurfTcl_ChanAppend _SurfTcl_ChanEnd \
    _SurfTcl_TakeTurn _SurfTcl_ResumeStopped _SurfTcl_ForgetMemoryUse \
    _TclZipfs_MountBuffer _Tcl_AttemptAlloc _Tcl_Free \
    _SurfTcl_CreateInterp _Tcl_DeleteInterp _Tcl_Preserve _Tcl_Release \
    _Tcl_GetObjResult _Tcl_SetObjResult _Tcl_SetObjErrorCode _Tcl_GetReturnOptions \
    _Tcl_NewListObj _Tcl_ListObjAppendElement

comma := ,
space := $() $()

OBJS     = $(patsubst src/%.c,build/obj/%.o,$(wildcard src/*.c))
DIST     = build/surftcl-bootstrap.mjs build/surftcl-eval.mjs \
           build/surftcl.mjs build/surftcl.wasm
PACKAGES = $(patsubst tcl/%/pkgIndex.tcl,build/surftcl-%.zip,$(wildcard tcl/*/pkgIndex.tcl))

.PHONY: all test test-suites test-main-loop test-limits test-panic test-upstream packages surftcl-demo clean distclean fullclean
.DELETE_ON_ERROR:

all: $(DIST) build/tests.zip

# ---- Tcl itself, from an unmodified source tree ----

$(TCLTAR):
	mkdir -p $(@D)
	wget -O $@.part $(TCLURL) && mv $@.part $@

$(TCL)/unix/configure: | $(TCLTAR)
	tar -C vendor -xf $(TCLTAR)

# Configure is told three things it can't work out for itself when
# cross-compiling:
#
#   -I.../zlib      Tcl falls back to its bundled zlib, but only adds the
#                   include path to zlib's own objects, not to tclZlib.c etc.
#   -DDUPTRAVERSE_  How deep the regexp compiler may recurse. Tcl's 15000 is
#                   for a desktop's stack. Chromium's runs out after 6400 or
#                   so, which is fatal, where reaching the limit is an error.
#   ac_cv_header_*  Emscripten ships sys/epoll.h without the rest of what the
#                   epoll notifier needs, so steer Tcl to select(). Neither
#                   ever runs: surftclNotifier.c replaces the notifier at boot.
$(TCL)/unix/Makefile: $(TCL)/unix/configure
	cd $(@D) && ac_cv_header_sys_epoll_h=no \
	    CFLAGS="-I$(CURDIR)/$(TCL)/compat/zlib -DDUPTRAVERSE_MAX_DEPTH=4000" \
	    emconfigure ./configure --disable-load --disable-shared

$(LIBTCL): $(TCL)/unix/Makefile
	cd $(@D) && emmake $(MAKE) $(@F)

# Order-only on the library so that two sub-makes never share the directory.
$(TCLZIP): $(TCL)/unix/Makefile | $(LIBTCL)
	cd $(@D) && emmake $(MAKE) $(@F)

# ---- SurfTcl ----

# Order-only: these need Tcl's headers unpacked and configured, but a
# re-configure is no reason to recompile them.
$(OBJS): build/obj/%.o: src/%.c src/surftcl.h Makefile | $(TCL)/unix/Makefile
	@mkdir -p $(@D)
	emcc $(CFLAGS_SURFTCL) -c $< -o $@

# Mounted at //zipfs:/lib/surftcl; every interpreter sources its init.tcl.
build/surftcl.zip: $(shell find tcl -type f)
	@mkdir -p $(@D)
	rm -f $@
	cd tcl && zip -rq $(CURDIR)/$@ .

# For the runners, under node and in the browser, to load as a page would.
build/tests.zip: tests/all.tcl $(wildcard tests/*.test)
	@mkdir -p $(@D)
	rm -f $@
	zip -jq $@ $^

build/surftcl.mjs: $(OBJS) $(LIBTCL) $(TCLZIP) build/surftcl.zip Makefile
	emcc $(LDFLAGS_SURFTCL) $(EMBED) $(OBJS) $(LIBTCL) -o $@

build/surftcl.wasm: build/surftcl.mjs

build/surftcl-bootstrap.mjs build/surftcl-eval.mjs: build/%: js/%
	@mkdir -p $(@D)
	cp $< $@

# A release zip holds one package directory at its root, so a consumer mounts
# it anywhere and adds the mountpoint to auto_path.
packages: $(PACKAGES)

$(PACKAGES): build/surftcl-%.zip: $(shell find tcl -type f)
	@mkdir -p $(@D)
	rm -f $@
	cd tcl && zip -rq $(CURDIR)/$@ $*

# `env node`, not bare node: emsdk_env.sh puts a *directory* named node/
# first in PATH, and make's own exec stops there instead of searching on.
test: test-suites test-main-loop test-limits test-panic

test-suites: all
	env node tests/run-headless.mjs

test-main-loop: all
	env node tests/main-loop.mjs

test-limits: all
	env node tests/limits.mjs

test-panic: all
	env node tests/panic-smoke.mjs

# ---- Tcl's own test suite ----

test-upstream: build/upstream/surftcl.mjs
	env node tests/upstream/run.mjs

# The same runtime, with the C half of Tcl's test suite linked in.
UPSTREAM_OBJS = tclTest.o tclTestObj.o tclTestProcBodyObj.o tclTestABSList.o \
    tclMutexTest.o tclThreadTest.o tclUnixTest.o

build/upstream/surftcl.mjs: $(DIST) tests/upstream/testInit.c tests/upstream/ws.js
	mkdir -p $(@D)/node_modules
	cd $(TCL)/unix && emmake $(MAKE) $(UPSTREAM_OBJS) libtclstub.a
	cp build/surftcl-bootstrap.mjs $(@D)/
	cp tests/upstream/ws.js $(@D)/node_modules/
	cp -R $(TCL)/tests $(@D)/
	rm -f $(@D)/tests.zip
	cd $(@D)/tests && zip -rq ../tests.zip .
	emcc $(CFLAGS_SURFTCL) $(LDFLAGS_SURFTCL) $(EMBED) $(OBJS) \
	    tests/upstream/testInit.c $(addprefix $(TCL)/unix/,$(UPSTREAM_OBJS)) \
	    $(LIBTCL) $(TCL)/unix/libtclstub.a -o $@

# The site keeps this tree's layout, so the pages' relative URLs work as-is.
surftcl-demo: all
	mkdir -p $(DEMOREPO)/build
	cp -R demo $(DEMOREPO)/
	cp $(DIST) build/tests.zip $(DEMOREPO)/build/
	cp demo/redirect.html $(DEMOREPO)/index.html

clean:
	rm -rf build
	if [ -e $(TCL)/unix/Makefile ]; then $(MAKE) -C $(TCL)/unix clean; fi

distclean:
	rm -rf build $(TCL)

fullclean: distclean
	rm -f $(TCLTAR)
