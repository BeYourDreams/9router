// Run: node tests/unit/app-config.check.mjs
import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DEFAULTS, ensureConfig, parseConfig, readConfig, updateIntervalMinutes } from "../../scripts/appConfig.cjs";

const dir = mkdtempSync(join(tmpdir(), "9router-config-"));
try {
  // missing file => defaults
  assert.deepEqual(readConfig(dir), CONFIG_DEFAULTS);

  // comments + trailing commas (the shipped template is JSONC)
  const parsed = parseConfig('{ // v\n "autoUpdate": false, /* off */ "updateCheckIntervalMinutes": 5, }');
  assert.equal(parsed.autoUpdate, false);
  assert.equal(parsed.updateCheckIntervalMinutes, 5);

  // hot reload: same process, file changed between reads
  const path = ensureConfig(dir, '{ "autoUpdate": true }');
  assert.equal(readConfig(dir).autoUpdate, true);
  writeFileSync(path, '{ "autoUpdate": false, "updateCheckIntervalMinutes": 0 }');
  assert.equal(readConfig(dir).autoUpdate, false);
  assert.equal(readConfig(dir).updateCheckIntervalMinutes, 0);

  // bad values fall back per field, never throw
  writeFileSync(path, '{ "autoUpdate": "nope", "updateCheckIntervalMinutes": -3 }');
  const cfg = readConfig(dir);
  assert.equal(cfg.autoUpdate, CONFIG_DEFAULTS.autoUpdate);
  assert.equal(cfg.updateCheckIntervalMinutes, CONFIG_DEFAULTS.updateCheckIntervalMinutes);

  // interval resolution: config, hot reload, env override, 0 disables
  writeFileSync(path, '{ "updateCheckIntervalMinutes": 3 }');
  assert.equal(updateIntervalMinutes(dir, undefined), 3);
  writeFileSync(path, '{ "updateCheckIntervalMinutes": 7 }');
  assert.equal(updateIntervalMinutes(dir, undefined), 7);
  assert.equal(updateIntervalMinutes(dir, "0"), 0);
  assert.equal(updateIntervalMinutes(dir, "2"), 2);
  assert.equal(updateIntervalMinutes(dir, "abc"), CONFIG_DEFAULTS.updateCheckIntervalMinutes);

  // broken JSON => defaults, no crash
  writeFileSync(path, "{ not json");
  assert.deepEqual(readConfig(dir), CONFIG_DEFAULTS);

  console.log("appConfig ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

