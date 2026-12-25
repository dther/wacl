// Stands in for the npm package "ws", which Emscripten's sockets load when
// they find themselves under node. The suite is there to say what works in a
// browser, where a page can't listen for connections or make a raw one.
//
// Emscripten turns an ErrnoError into errno, and so into an ordinary Tcl error.

const EOPNOTSUPP = 138;

class Unsupported {
  constructor() { throw { name: "ErrnoError", errno: EOPNOTSUPP }; }
}

module.exports = Unsupported;
module.exports.Server = Unsupported;
