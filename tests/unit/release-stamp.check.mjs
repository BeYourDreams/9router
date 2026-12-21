import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatStamp, releaseStamp, writeReleaseStamp } from "../../scripts/releaseStamp.mjs";

test("version switch stamps to the second; re-applying keeps the stamp", () => {
  const dir = mkdtempSync(join(tmpdir(), "9r-stamp-"));
  try {
    writeFileSync(join(dir, ".current"), "v1\n");
    writeReleaseStamp(dir, "v1");
    const first = releaseStamp(dir);
    assert.equal(first.tag, "v1");
    assert.match(first.updatedAt, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    writeReleaseStamp(dir, "v1");
    assert.equal(releaseStamp(dir).updatedAt, first.updatedAt);
    // New version: caller writes marker after stamping (mirrors finishUpdate).
    writeReleaseStamp(dir, "v2");
    writeFileSync(join(dir, ".current"), "v2\n");
    assert.equal(releaseStamp(dir).tag, "v2");
    assert.match(releaseStamp(dir).updatedAt, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("old install without sidecar falls back to marker mtime", () => {
  const dir = mkdtempSync(join(tmpdir(), "9r-stamp-"));
  try {
    writeFileSync(join(dir, ".current"), "v1\n");
    assert.match(releaseStamp(dir).updatedAt, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    assert.match(formatStamp(new Date(0)), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
