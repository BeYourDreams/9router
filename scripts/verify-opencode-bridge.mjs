// temporary end-to-end check for opencodeFreeBridge bun resolution
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

const PORT = process.env.OPENCODE_FREE_BRIDGE_PORT || 20135;
const t0 = Date.now();
console.log("importing (triggers sidecar boot)...");
const mod = await import("../open-sse/services/opencodeFreeBridge.js");
const { resolveBunBinSync } = mod;

// 1. plain resolution: a real bun executable
const bin = resolveBunBinSync();
assert(bin && existsSync(bin), "bun must resolve to an existing path: " + bin);

// 2. path independence: simulate a machine where %APPDATA%\npm is not the
//    prefix and PATH is empty — npm must still be found beside node and the
//    global root must still yield bun.
process.env.APPDATA = "";
process.env.PATH = "";
const bin2 = resolveBunBinSync();
assert(bin2 && existsSync(bin2), "bun must resolve without PATH/APPDATA: " + bin2);
console.log("resolved:", bin);
console.log("without PATH/APPDATA:", bin2);

// 3. opt-in (110MB): a machine with no npm and no direct github access must
//    still get bun from the mirror, checksum-verified and runnable.
//    DATA_DIR=<empty dir> OPENCODE_VERIFY_DOWNLOAD=1 node scripts/verify-opencode-bridge.mjs
if (process.env.OPENCODE_VERIFY_DOWNLOAD) {
  const downloaded = await mod.downloadBun();
  assert(downloaded && existsSync(downloaded), "mirror download must yield a bun binary: " + downloaded);
  assert(resolveBunBinSync() === downloaded, "the downloaded bun must be the first candidate");
  console.log("downloaded:", downloaded);
}

for (let i = 0; i < 30; i++) {
  await new Promise(r => setTimeout(r, 1000));
  const ok = await fetch(`http://127.0.0.1:${PORT}/health`).then(r => r.ok).catch(() => false);
  console.log("t+" + (i + 1) + "s health:", ok);
  if (ok) break;
}
console.log("elapsed_ms", Date.now() - t0);
process.exit(0);
