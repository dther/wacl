# SurfTcl build — Tcl in the browser. Needs Emscripten on the PATH.
#
#   make                build/surftcl-bootstrap.mjs, the module pages import,
#                       with surftcl.mjs and surftcl.wasm beside it
#   make test           build, then run the test suites under node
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

LDFLAGS_SURFTCL = $(OPTIMIZE) \
    -s MODULARIZE -s EXPORT_ES6 -s EXPORT_NAME=createSurfTcl \
    -s FORCE_FILESYSTEM=1 \
    -s ALLOW_TABLE_GROWTH=1 \
    -s ALLOW_MEMORY_GROWTH=1 \
    -s EXPORTED_RUNTIME_METHODS=cwrap,ccall,FS,addFunction,removeFunction,getValue,UTF8ToString,HEAPU8 \
    -s EXPORTED_FUNCTIONS=$(subst $(space),$(comma),$(strip $(EXPORTS)))

EXPORTS = _main _malloc _free \
    _SurfTcl_GetInterp _SurfTcl_Eval _SurfTcl_GetStringResult \
    _SurfTcl_RegisterJsFn _SurfTcl_RevokeJsFn \
    _SurfTcl_SetJsResultString _SurfTcl_AppendJsErrorCodeElement \
    _SurfTcl_Panic \
    _SurfTcl_ChanWrite _SurfTcl_ChanCloseFromJs _SurfTcl_ChanExists _SurfTcl_ChanNames \
    _SurfTcl_InitJsStringObj _SurfTcl_GetJsStringObjRep _SurfTcl_ReleaseJsStringObj \
    _SurfTcl_EvalObj _SurfTcl_GetReturnOptions _SurfTcl_GetErrorCode \
    _SurfTcl_GetErrorInfo _SurfTcl_ReleaseReturnOptions

comma := ,
space := $() $()

OBJS     = $(patsubst src/%.c,build/obj/%.o,$(wildcard src/*.c))
DIST     = build/surftcl-bootstrap.mjs build/surftcl.mjs build/surftcl.wasm
PACKAGES = $(patsubst tcl/%/pkgIndex.tcl,build/surftcl-%.zip,$(wildcard tcl/*/pkgIndex.tcl))

.PHONY: all test test-suites test-panic packages surftcl-demo clean distclean fullclean
.DELETE_ON_ERROR:

all: $(DIST)

# ---- Tcl itself, from an unmodified source tree ----

$(TCLTAR):
	mkdir -p $(@D)
	wget -O $@.part $(TCLURL) && mv $@.part $@

$(TCL)/unix/configure: | $(TCLTAR)
	tar -C vendor -xf $(TCLTAR)

# Configure is told two things it can't work out for itself when
# cross-compiling:
#
#   CFLAGS          Tcl falls back to its bundled zlib, but only adds the
#                   include path to zlib's own objects, not to tclZlib.c etc.
#   ac_cv_header_*  Emscripten ships sys/epoll.h without the rest of what the
#                   epoll notifier needs, so steer Tcl to select(). Neither
#                   ever runs: surftclNotifier.c replaces the notifier at boot.
$(TCL)/unix/Makefile: $(TCL)/unix/configure
	cd $(@D) && ac_cv_header_sys_epoll_h=no \
	    CFLAGS="-I$(CURDIR)/$(TCL)/compat/zlib" \
	    emconfigure ./configure --disable-load --disable-shared

$(LIBTCL): $(TCL)/unix/Makefile
	cd $(@D) && emmake $(MAKE) $(@F)

# Order-only on the library so that two sub-makes never share the directory.
$(TCLZIP): $(TCL)/unix/Makefile | $(LIBTCL)
	cd $(@D) && emmake $(MAKE) $(@F)

# ---- SurfTcl ----

# Order-only: these need Tcl's headers unpacked and configured, but a
# re-configure is no reason to recompile them.
$(OBJS): build/obj/%.o: src/%.c src/surftcl.h | $(TCL)/unix/Makefile
	@mkdir -p $(@D)
	emcc $(CFLAGS_SURFTCL) -c $< -o $@

# Mounted at //zipfs:/lib/surftcl; every interpreter sources its init.tcl.
build/surftcl.zip: $(shell find tcl -type f)
	@mkdir -p $(@D)
	rm -f $@
	cd tcl && zip -rq $(CURDIR)/$@ .

build/surftcl.mjs: $(OBJS) $(LIBTCL) $(TCLZIP) build/surftcl.zip
	emcc $(LDFLAGS_SURFTCL) $(OBJS) $(LIBTCL) \
	    --embed-file $(TCLZIP)@/lib/tcl.zip \
	    --embed-file build/surftcl.zip@/lib/surftcl.zip \
	    -o $@

build/surftcl.wasm: build/surftcl.mjs

build/surftcl-bootstrap.mjs: js/surftcl-bootstrap.mjs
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
test: test-suites test-panic

test-suites: all
	env node tests/run-headless.mjs

test-panic: all
	env node tests/panic-smoke.mjs

# The site keeps this tree's layout, so the pages' relative URLs work as-is.
surftcl-demo: all
	mkdir -p $(DEMOREPO)/build $(DEMOREPO)/tests
	cp -R demo $(DEMOREPO)/
	cp $(DIST) $(DEMOREPO)/build/
	cp tests/all.tcl tests/*.test $(DEMOREPO)/tests/
	cp demo/redirect.html $(DEMOREPO)/index.html

clean:
	rm -rf build
	if [ -e $(TCL)/unix/Makefile ]; then $(MAKE) -C $(TCL)/unix clean; fi

distclean:
	rm -rf build $(TCL)

fullclean: distclean
	rm -f $(TCLTAR)
