import test from "node:test";
import assert from "node:assert/strict";
import { buildReleaseNotes } from "../../scripts/release-notes.mjs";

test("release notes list every file with its role, then the commits", () => {
  const out = buildReleaseNotes("v9.9.9", ["abc1234 fix: one", "def5678 feat: two"]);
  assert.ok(out.startsWith("## Files\n"));
  assert.ok(out.includes("- `9router-standalone-v9.9.9.tar.gz` — Standalone bundle:"));
  assert.ok(out.includes("- `9router-standalone-v9.9.9.tar.gz.sha256` — SHA-256 checksum of the standalone tarball."));
  assert.ok(out.includes("- `9router-win-x64.zip` — Windows bundle:"));
  assert.ok(out.includes("- `9router-launcher-v9.9.9.zip` — Windows launcher self-update bundle:"));
  assert.ok(out.includes("- `9router-launcher-v9.9.9.zip.sha256` — SHA-256 checksum of the Windows launcher bundle."));
  assert.ok(out.includes("## Recent commits"));
  assert.ok(out.includes("- abc1234 fix: one\n- def5678 feat: two\n"));
});
