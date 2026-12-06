// Runnable self-check for the regression gate (no test framework):
//   node tests/__baseline__/selfcheck.mjs
// Guards the two ways this gate used to lie: absolute report paths decoded as
// "undefined :: …", and a file that fails to load counted as green.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE = path.join(HERE, "verify-no-regression.mjs");
const ROOT = path.resolve(HERE, "../..");

const winPath = path.join(ROOT, "tests", "unit", "win.test.js").split("/").join("\\");
const suitePath = path.join(ROOT, "tests", "unit", "suite.test.js");
const okPath = path.join(ROOT, "tests", "unit", "ok.test.js");

const report = {
  config: { version: "5.0.0" },
  testResults: [
    { name: winPath, status: "failed", assertionResults: [{ fullName: "win thing breaks", status: "failed" }] },
    { name: suitePath, status: "failed", assertionResults: [] },
    { name: okPath, status: "passed", assertionResults: [{ fullName: "ok thing works", status: "passed" }] },
  ],
};

const dir = mkdtempSync(path.join(os.tmpdir(), "9r-gate-"));
try {
  const results = path.join(dir, "results.json");
  writeFileSync(results, JSON.stringify(report));
  const run = (args) => spawnSync(process.execPath, [GATE, results, ...args], { encoding: "utf8" });

  // 1. Only the assertion failure is known → the suite-level one must surface,
  //    as a repo-relative path and never as "undefined ::".
  const partial = path.join(dir, "partial.txt");
  writeFileSync(partial, "# comment ignored\n\n");
  const out1 = run(["--baseline", partial, "--list"]);
  assert.equal(out1.status, 1, "gate must fail on unknown failures");
  assert.match(out1.stderr, /tests\/unit\/win\.test\.js :: win thing breaks/);
  assert.match(out1.stderr, /tests\/unit\/suite\.test\.js :: <suite>/);
  assert.doesNotMatch(out1.stderr, /undefined ::/);
  assert.doesNotMatch(out1.stderr, /ok\.test\.js/);
  // Without --list the report stays per-file, so names must not leak in.
  assert.doesNotMatch(run(["--baseline", partial]).stderr, /win thing breaks/);

  // 2. --list prints the test names, and a complete baseline turns it green.
  const full = path.join(dir, "full.txt");
  writeFileSync(full, "tests/unit/win.test.js :: win thing breaks\ntests/unit/suite.test.js :: <suite>\n");
  const out2 = run(["--baseline", full, "--list"]);
  assert.equal(out2.status, 0, `expected green, got: ${out2.stderr}`);
  assert.match(out2.stdout, /No regression/);

  // 3. --bless records exactly the current failures, comments stripped on read.
  const blessed = path.join(dir, "blessed.txt");
  writeFileSync(blessed, "");
  assert.equal(run(["--baseline", blessed, "--bless"]).status, 0);
  const lines = readFileSync(blessed, "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  assert.deepEqual(lines.sort(), [
    "tests/unit/suite.test.js :: <suite>",
    "tests/unit/win.test.js :: win thing breaks",
  ]);
  assert.equal(run(["--baseline", blessed]).status, 0, "blessing must make the gate green");

  console.log("selfcheck ok — 3 groups");
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
