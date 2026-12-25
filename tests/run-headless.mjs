#!/usr/bin/env node
// Runs tests/*.test under node, through the same tests/all.tcl driver the
// browser runner (demo/tests/) uses. Exits 0 if everything passes.
//
// Usage:  node tests/run-headless.mjs   (or `make test`, which builds first)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const bootstrap = path.resolve(here, '..', 'build', 'surftcl-bootstrap.mjs');
if (!fs.existsSync(bootstrap)) {
  console.error('missing build/surftcl-bootstrap.mjs — run `make` first');
  process.exit(2);
}

const { default: SurfTcl } = await import(pathToFileURL(bootstrap));
const { GrantEval } = await import(new URL('surftcl-eval.mjs', pathToFileURL(bootstrap)));

SurfTcl.stdout.sink = (t) => process.stdout.write(t);
SurfTcl.stderr.sink = (t) => process.stderr.write(t);

const interp = new SurfTcl.Interp();
GrantEval(interp);

const FS = SurfTcl.Module.FS;
FS.mkdirTree('/tests');
for (const name of fs.readdirSync(here)) {
  if (/\.(test|tcl)$/.test(name)) {
    FS.writeFile('/tests/' + name, fs.readFileSync(path.join(here, name)));
  }
}

try {
  interp.Eval('source /tests/all.tcl');
} catch (e) {
  console.error('\nharness error: ' + (e.errorInfo || e.message || e));
  process.exit(2);
}

const failed = +interp.Eval('set ::tcltest::numTests(Failed)');
process.exit(failed > 0 ? 1 : 0);
