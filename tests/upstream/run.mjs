#!/usr/bin/env node
// Runs the test suite that comes with Tcl, to see how much of Tcl still works
// as SurfTcl. A browser tab has no processes, signals, or raw sockets, so some
// of it never will: known-failures.txt says which, and this exits 1 only if
// something fails that isn't in there.
//
//   node tests/upstream/run.mjs                    (or `make test-upstream`)
//   node tests/upstream/run.mjs string lsearch     only string.test and lsearch.test
//   node tests/upstream/run.mjs --update           also rewrite known-failures.txt
//
// Each file gets a process and a fresh runtime, because some of them take the
// runtime down. The full output is in build/upstream/logs/.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TIMEOUT_MS = 60_000;
const SLOW = ['unicodeNormalize.test', 'timer.test'];  // so they go first
const UNFINISHED = '(did not finish)';
const FINISHED = '---- finished';

const here = path.dirname(fileURLToPath(import.meta.url));
const build = path.resolve(here, '../../build/upstream');
const testDir = path.join(build, 'tests');
const knownFile = path.join(here, 'known-failures.txt');

if (process.argv[2] === '--one') await runOne(...process.argv.slice(3));
else await runAll(...process.argv.slice(2));

// ---- one file, in this process ----

async function runOne(file) {
  const { default: SurfTcl } = await import(path.join(build, 'surftcl-bootstrap.mjs'));
  SurfTcl.stdout.sink = SurfTcl.stderr.sink = (text) => fs.writeSync(1, text);

  const { FS } = SurfTcl.Module;
  const copy = (from, to) => {
    FS.mkdirTree(to);
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const [source, target] = [path.join(from, entry.name), `${to}/${entry.name}`];
      if (entry.isDirectory()) copy(source, target);
      else FS.writeFile(target, fs.readFileSync(source));
    }
  };
  copy(testDir, '/tcltests');
  FS.mkdirTree('/work');

  // Without [exec], tests that would start a process are skipped, not failed.
  const interp = new SurfTcl.Interp();
  interp.Eval(`
    rename exec {}
    set argv0 tcltest
    set argv {}
    set argc 0
    set tcl_interactive 0
    lappend auto_path /tcltests
    cd /work
    package require tcltest
    namespace import ::tcltest::*
    configure -testdir /tcltests -tmpdir /work -verbose {body error}
  `);

  // [info frame] counts from the outermost script, which has to be the file.
  const script = new SurfTcl.__JsStringTclObj(`/tcltests/${file}`);
  const code = SurfTcl.Module._EvalTestFile(interp._ptr, script.ptr);
  const outcome = code === 0 ? FINISHED : interp.Eval('set ::errorInfo');

  // A file that stopped early, or skipped itself, hasn't reported its count.
  interp.Eval('if {$::tcltest::numTests(Total)} { ::tcltest::cleanupTests }');
  fs.writeSync(1, `\n${outcome}\n`);
  process.exit(0);
}

// ---- all of them ----

async function runAll(...args) {
  const update = args[0] === '--update';
  const wanted = (update ? args.slice(1) : args).map((name) => name.replace(/(\.test)?$/, '.test'));
  const files = fs.readdirSync(testDir)
    .filter((name) => wanted.length === 0 ? name.endsWith('.test') : wanted.includes(name));
  fs.mkdirSync(path.join(build, 'logs'), { recursive: true });

  const totals = { Total: 0, Passed: 0, Skipped: 0, Failed: 0 };
  const failures = new Set();
  const queue = [...new Set([...SLOW.filter((name) => files.includes(name)), ...files])];
  const worker = async () => {
    for (let file; (file = queue.shift());) {
      const output = await runInChild(file);
      fs.writeFileSync(path.join(build, 'logs', file + '.log'), output);
      for (const [, name] of output.matchAll(/^==== (\S+) .*FAILED$/gm)) failures.add(`${file} ${name}`);
      if (!output.includes(FINISHED)) failures.add(`${file} ${UNFINISHED}`);
      for (const [, ...counts] of output.matchAll(/\bTotal\s+(\d+)\s+Passed\s+(\d+)\s+Skipped\s+(\d+)\s+Failed\s+(\d+)/g)) {
        Object.keys(totals).forEach((key, i) => { totals[key] += +counts[i]; });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(os.availableParallelism(), 8) }, worker));

  const known = readKnown().filter((line) => files.includes(line.split(' ')[0]));
  const unexpected = [...failures].filter((line) => !known.includes(line)).sort();
  const fixed = known.filter((line) => !failures.has(line));
  const unfinished = [...failures].filter((line) => line.endsWith(UNFINISHED)).length;

  console.log(`${files.length} files, of which ${unfinished} did not finish`);
  console.log(Object.entries(totals).map(([key, n]) => `  ${key.toLowerCase()} ${n}`).join('\n'));
  if (fixed.length) console.log(`\nknown failures that didn't fail:\n  ${fixed.join('\n  ')}`);
  if (unexpected.length) console.log(`\nNEW FAILURES:\n  ${unexpected.join('\n  ')}`);

  if (update) {
    const others = readKnown().filter((line) => !files.includes(line.split(' ')[0]));
    const comments = fs.readFileSync(knownFile, 'utf8').split('\n').filter((line) => line.startsWith('#'));
    fs.writeFileSync(knownFile, [...comments, ...[...others, ...failures].sort()].join('\n') + '\n');
    console.log(`\nupdated ${path.relative(process.cwd(), knownFile)}`);
  }
  process.exit(unexpected.length && !update ? 1 : 0);
}

function readKnown() {
  return fs.readFileSync(knownFile, 'utf8').split('\n').filter((line) => line && !line.startsWith('#'));
}

function runInChild(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--one', file],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    const timer = setTimeout(() => {
      chunks.push(Buffer.from(`\nkilled after ${TIMEOUT_MS / 1000} seconds\n`));
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    child.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString()); });
  });
}
