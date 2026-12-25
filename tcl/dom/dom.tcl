# surftcl::dom — bind Tcl scripts to DOM events, and manipulate the page
# directly. Consistently "trust JS to be JS": values cross the bridge as
# strings, dot-paths work for property access and method lookup, and
# there is no Tcl-side modelling of the DOM.
#
# Selectors are standard CSS (`#id`, `.class`, `div > p[data-x]`, …)
# and resolved through `document.querySelector`. Inside a `surftcl::dom
# each` script, the special selector `:this` refers to the currently-
# iterated element.
#
# Events:
#
#   surftcl::dom bind SELECTOR EVENT SCRIPT       -> handle
#       Adds a listener via addEventListener (composes — no
#       interference with other listeners). Returns an opaque handle.
#       SCRIPT runs each time the event fires; inside it,
#       `[surftcl::dom event FIELD]` pulls fields off the current event.
#
#   surftcl::dom unbind HANDLE
#       Removes the listener bind returned.
#
#   surftcl::dom event FIELD                      -> string
#       Lazy dot-path lookup on the current event:
#           [surftcl::dom event type]            -> "click"
#           [surftcl::dom event clientX]         -> "150"
#           [surftcl::dom event target.id]       -> "my-button"
#       Missing paths and non-primitive endpoints return the empty
#       string. Outside a handler, returns "".
#
# Properties, methods, content (all selector-driven):
#
#   surftcl::dom prop  SEL PATH ?VALUE?           -> string | void
#       Get/set arbitrary properties via dot-path. PATH is a JS-style
#       dotted lookup: `id`, `dataset.userId`, `parentElement.id`, …
#       On get, primitive endpoints stringify; objects/functions/null
#       give "". On set, assigns to the last segment.
#
#   surftcl::dom style SEL CSSPROP ?VALUE?        -> string | void
#       Get/set inline styles. CSSPROP can be CSS-hyphenated
#       (`background-color`) or camelCase (`backgroundColor`); the
#       getProperty/setProperty path accepts either.
#
#   surftcl::dom call  SEL METHOD ?ARG ...?       -> string
#       Call a method by dot-path. ARGs are strings, passed verbatim.
#       Return is stringified; "" for undefined/null/objects.
#       Examples:
#           surftcl::dom call #btn focus
#           surftcl::dom call #btn classList.add highlighted
#           surftcl::dom call body.firstElementChild scrollIntoView
#
#   surftcl::dom html  SEL ?HTML?                 -> string | void
#       Get/set innerHTML. NOT sanitised — same XSS surface as
#       calling innerHTML directly. Use `text` for untrusted data.
#
#   surftcl::dom text  SEL ?TEXT?                 -> string | void
#       Get/set textContent. Safe for untrusted data; the browser
#       handles all escaping.
#
#   surftcl::dom before  SEL HTML
#       insertAdjacentHTML(beforebegin, …). Inserts HTML *before* the
#       element itself, as a previous sibling. Requires SEL to have
#       a parent.
#
#   surftcl::dom prepend SEL HTML
#       insertAdjacentHTML(afterbegin, …). Inserts HTML as the first
#       child of SEL. Same XSS surface as `html`.
#
#   surftcl::dom append  SEL HTML
#       insertAdjacentHTML(beforeend, …). Inserts HTML as the last
#       child of SEL. Same XSS surface as `html`.
#
#   surftcl::dom after   SEL HTML
#       insertAdjacentHTML(afterend, …). Inserts HTML *after* the
#       element, as a next sibling. Requires SEL to have a parent.
#
#   surftcl::dom remove SEL
#       elt.remove().
#
#   surftcl::dom each   SEL BODY                  -> count
#       Iterate all matches. BODY runs in the caller's scope
#       (uplevel 1), with `:this` resolving to the current element
#       inside any of the ops above. `break`, `continue`, `return`
#       from BODY do what their names say.
#
#       Iteration is driven from the Tcl side, which is what lets
#       them.
#
# Nesting: each + bind handlers + nested each all maintain proper
# stacks for current-event and current-element. The inner frame
# wins; the outer frame is restored on exit.

if {[info commands ::surftcl::js::names] eq ""} {
    error "surftcl::dom requires the surftcl JS bridge"
}
if {[lsearch -exact [::surftcl::js::names] eval] < 0} {
    error "surftcl::dom install requires the host to have granted `eval`"
}

namespace eval ::surftcl::dom {
    namespace export bind unbind event \
                     prop style call html text \
                     before prepend append after remove each
    namespace ensemble create
}

::surftcl::js::call eval {
    // Runs once for each interpreter that loads the package. The functions
    // are the page's, so only the first one defines them.
    if (!BridgedJsFunction.get("surftcl_dom_bind")) {
        const bindings = new Map();
        const queryLists = new Map();
        const elementStack = [];
        let counter = 0;
        let currentEvent = null;
        let currentElement = null;

        const fail = (message, ...errorCode) => {
            throw TclResult.error(message, { errorCode: ["SURFTCL", "DOM", ...errorCode] });
        };

        const resolveSel = (sel) => {
            if (sel === ":this") {
                if (currentElement === null) {
                    throw new Error("surftcl::dom: `:this` is only valid inside `each`");
                }
                return currentElement;
            }
            return document.querySelector(sel)
                ?? fail("no element matches selector: " + sel, "NOMATCH");
        };

        const dotGet = (obj, path) =>
            path.split(".").reduce((value, key) => value?.[key], obj);

        // The object a dot-path's last segment is on, and that segment.
        const dotOwner = (obj, path, what) => {
            const parts = path.split(".");
            const last = parts.pop();
            const owner = parts.reduce((value, key) => value?.[key], obj);
            return [owner ?? fail(`no such ${what} path: ${path}`, "NOPATH"), last];
        };

        const serialize = (v) =>
            v === undefined || v === null || typeof v === "object" || typeof v === "function"
                ? "" : String(v);

        const define = (name, fn) => new BridgedJsFunction("surftcl_dom_" + name, fn);

        define("bind", (interp, selector, type, script) => {
            const elt = resolveSel(selector);
            const handle = "wd" + (++counter);
            const listener = (e) => {
                if (interp.deleted) {
                    elt.removeEventListener(type, listener);
                    return;
                }
                const previous = [currentEvent, currentElement];
                // The bound element becomes `:this` for the handler's body.
                // Same unification as `each` — current element is whatever the
                // current operation says it is; outside both it's null and
                // `:this` errors. Nested binds and each stack cleanly via the
                // save/restore here.
                [currentEvent, currentElement] = [e, elt];
                try {
                    interp.Eval(script);
                } catch (err) {
                    SurfTcl.onError(`dom handler (${type} on ${selector})`, err);
                } finally {
                    [currentEvent, currentElement] = previous;
                }
            };
            elt.addEventListener(type, listener);
            bindings.set(handle, { interp, elt, type, listener });
            return handle;
        });

        define("unbind", (interp, handle) => {
            const b = bindings.get(handle);
            if (b?.interp !== interp) return;
            b.elt.removeEventListener(b.type, b.listener);
            bindings.delete(handle);
        });

        define("event", (interp, path) => serialize(dotGet(currentEvent, path)));

        define("prop", (interp, sel, path, ...value) => {
            const elt = resolveSel(sel);
            if (value.length === 0) return serialize(dotGet(elt, path));
            const [owner, last] = dotOwner(elt, path, "property");
            owner[last] = value[0];
        });

        define("style", (interp, sel, prop, ...value) => {
            const { style } = resolveSel(sel);
            if (value.length === 0) return style.getPropertyValue(prop);
            style.setProperty(prop, value[0]);
        });

        define("call", (interp, sel, path, ...args) => {
            const [owner, last] = dotOwner(resolveSel(sel), path, "method");
            if (typeof owner[last] !== "function") fail("not a method: " + path, "NOPATH");
            return serialize(owner[last](...args));
        });

        define("html", (interp, sel, ...value) => {
            const elt = resolveSel(sel);
            if (value.length === 0) return elt.innerHTML;
            elt.innerHTML = value[0];
        });

        define("text", (interp, sel, ...value) => {
            const elt = resolveSel(sel);
            if (value.length === 0) return elt.textContent;
            elt.textContent = value[0];
        });

        // One primitive backing before / prepend / append / after: position is
        // one of the standard insertAdjacentHTML positions, and the Tcl-side
        // procs pick the right one for their name.
        define("insert", (interp, sel, position, html) =>
            resolveSel(sel).insertAdjacentHTML(position, html));

        define("remove", (interp, sel) => resolveSel(sel).remove());

        // each is driven from Tcl-side: begin captures the NodeList under a
        // handle, step shifts currentElement to list[i], end restores the
        // previous currentElement and frees the list. The elementStack
        // handles nested each cleanly.
        define("each_begin", (interp, sel) => {
            const list = document.querySelectorAll(sel);
            const handle = "ql" + (++counter);
            queryLists.set(handle, list);
            elementStack.push(currentElement);
            return handle + " " + list.length;
        });

        define("each_step", (interp, handle, i) => {
            const list = queryLists.get(handle)
                ?? fail("no such query list: " + handle, "NOHANDLE");
            currentElement = list[i];
        });

        define("each_end", (interp, handle) => {
            queryLists.delete(handle);
            currentElement = elementStack.pop();
        });
    }

    for (const name of ["bind", "unbind", "event", "prop", "style", "call", "html", "text",
                        "insert", "remove", "each_begin", "each_step", "each_end"]) {
        BridgedJsFunction.get("surftcl_dom_" + name).grant(this);
    }
}

proc ::surftcl::dom::bind {selector event script} {
    ::surftcl::js::call surftcl_dom_bind $selector $event $script
}

proc ::surftcl::dom::unbind {handle} {
    ::surftcl::js::call surftcl_dom_unbind $handle
}

proc ::surftcl::dom::event {field} {
    ::surftcl::js::call surftcl_dom_event $field
}

proc ::surftcl::dom::prop {sel path args} {
    switch -- [llength $args] {
        0 { ::surftcl::js::call surftcl_dom_prop $sel $path }
        1 { ::surftcl::js::call surftcl_dom_prop $sel $path [lindex $args 0] }
        default {
            return -code error \
                "wrong # args: should be \"surftcl::dom prop sel path ?value?\""
        }
    }
}

proc ::surftcl::dom::style {sel prop args} {
    switch -- [llength $args] {
        0 { ::surftcl::js::call surftcl_dom_style $sel $prop }
        1 { ::surftcl::js::call surftcl_dom_style $sel $prop [lindex $args 0] }
        default {
            return -code error \
                "wrong # args: should be \"surftcl::dom style sel cssprop ?value?\""
        }
    }
}

proc ::surftcl::dom::call {sel method args} {
    ::surftcl::js::call surftcl_dom_call $sel $method {*}$args
}

proc ::surftcl::dom::html {sel args} {
    switch -- [llength $args] {
        0 { ::surftcl::js::call surftcl_dom_html $sel }
        1 { ::surftcl::js::call surftcl_dom_html $sel [lindex $args 0] }
        default {
            return -code error \
                "wrong # args: should be \"surftcl::dom html sel ?html?\""
        }
    }
}

proc ::surftcl::dom::text {sel args} {
    switch -- [llength $args] {
        0 { ::surftcl::js::call surftcl_dom_text $sel }
        1 { ::surftcl::js::call surftcl_dom_text $sel [lindex $args 0] }
        default {
            return -code error \
                "wrong # args: should be \"surftcl::dom text sel ?text?\""
        }
    }
}

proc ::surftcl::dom::before {sel html} {
    ::surftcl::js::call surftcl_dom_insert $sel beforebegin $html
}

proc ::surftcl::dom::prepend {sel html} {
    ::surftcl::js::call surftcl_dom_insert $sel afterbegin $html
}

proc ::surftcl::dom::append {sel html} {
    ::surftcl::js::call surftcl_dom_insert $sel beforeend $html
}

proc ::surftcl::dom::after {sel html} {
    ::surftcl::js::call surftcl_dom_insert $sel afterend $html
}

proc ::surftcl::dom::remove {sel} {
    ::surftcl::js::call surftcl_dom_remove $sel
}

proc ::surftcl::dom::each {sel body} {
    set info [::surftcl::js::call surftcl_dom_each_begin $sel]
    lassign $info handle count
    try {
        for {set i 0} {$i < $count} {incr i} {
            ::surftcl::js::call surftcl_dom_each_step $handle $i
            uplevel 1 $body
        }
    } finally {
        ::surftcl::js::call surftcl_dom_each_end $handle
    }
    return $count
}

package provide surftcl::dom 0.0
