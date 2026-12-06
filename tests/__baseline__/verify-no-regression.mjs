// Gate: compare a vitest JSON report against the known-fails baseline.
// PASS if nothing fails that the baseline does not already list. New tests are allowed.
//
// Usage: node tests/__baseline__/verify-no-regression.mjs <results.json>
//        --list      print every regressing test name, not just per-file counts
//        --baseline <file>  read/write another baseline (used by the self-check)
//        --bless     add the current failures to the baseline (verify them first!)
import { readFileSync, writeFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const DEFAULT_BASELINE = path.join(HERE, "known-fails.txt");

const flag = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : i;
};

// Reports carry absolute paths ("/app/…" in the Docker job, "D:\…" on Windows),
// the baseline stores repo-relative POSIX ones — splitting on a literal "/app/"
// silently produced "undefined :: …" and flagged every known failure as new.
const toFile = (name) =>
  path.relative(ROOT, path.resolve(name.replace(/\\/g, "/"))).split(path.sep).join("/");

export function failingEntries(report) {
  return (report.testResults || []).flatMap((f) => {
    const file = toFile(f.name);
    const bad = (f.assertionResults || [])
      .filter((a) => a.status === "failed")
      .map((a) => `${file} :: ${a.fullName}`);
    // A file that dies on import or in a beforeAll/afterAll hook is reported as
    // a failed file with no failed assertions; without this the gate reads green.
    if (!bad.length && f.status === "failed") bad.push(`${file} :: <suite>`);
    return bad;
  });
}

export function loadBaseline(file) {
  return new Set(
    readFileSync(file, "utf8")
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith("#")),
  );
}

export function regressionsAgainst(report, baselineFile) {
  const known = loadBaseline(baselineFile);
  return failingEntries(report).filter((e) => !known.has(e));
}

const resultsPath = process.argv[2];
if (!resultsPath || resultsPath.startsWith("--")) {
  console.error("Usage: node tests/__baseline__/verify-no-regression.mjs <results.json> [--list] [--baseline <file>] [--bless]");
  process.exit(2);
}

const bl = flag("--baseline");
const baselineFile = bl === null ? DEFAULT_BASELINE : process.argv[bl + 1];
const report = JSON.parse(readFileSync(resultsPath, "utf8"));
const fails = failingEntries(report);

if (flag("--bless") !== null) {
  const header = [
    "# Known failures, one \"<repo-relative file> :: <full test name>\" per line.",
    "# A line whose test starts passing should be deleted; a new failure here must",
    "# be triaged before it is added (see verify-no-regression.mjs --bless).",
    `# Blessed ${new Date().toISOString().slice(0, 10)} against ${resultsPath}.`,
  ];
  // Additive: an entry recorded on another platform (Linux CI, with network)
  // is still true here, dropping it would turn a known failure into a regression.
  const kept = [...loadBaseline(baselineFile)];
  const merged = [...new Set(kept.concat(fails))].sort();
  writeFileSync(baselineFile, header.concat(merged).join("\n") + "\n");
  console.log(`✅ baseline updated: +${merged.length - kept.length} new, ${merged.length} total → ${baselineFile}`);
  process.exit(0);
}

const regressions = fails.filter((e) => !loadBaseline(baselineFile).has(e));

if (regressions.length) {
  const byFile = new Map();
  for (const line of regressions) {
    const file = line.split(" :: ")[0];
    byFile.set(file, (byFile.get(file) || 0) + 1);
  }
  console.error(`\n❌ REGRESSION: ${regressions.length} failure(s) not in the baseline, across ${byFile.size} file(s):\n`);
  for (const [file, n] of byFile) console.error(`  ${String(n).padStart(3)}  ${file}`);
  if (flag("--list") !== null) {
    console.error("\nTest names:");
    regressions.forEach((f) => console.error("  - " + f));
  } else {
    console.error("\n(re-run with --list for the individual test names)");
  }
  process.exit(1);
}
console.log(`✅ No regression. (fails now=${fails.length}, baseline=${loadBaseline(baselineFile).size})`);
