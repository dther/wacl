# Sourced by SurfTcl_Init in each interpreter, once the C commands exist.

lappend auto_path [file dirname [info script]]

namespace eval ::surftcl::chan {
    namespace export open names
    namespace ensemble create
}
