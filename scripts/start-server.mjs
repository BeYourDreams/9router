// `npm start` wrapper.
//
// Three failure modes this exists to prevent:
//
//  1. MODULE_NOT_FOUND for `.next/standalone/custom-server.js` — that file only
//     appears after a successful `next build` + a copy step, so a missing or
//     interrupted build used to surface as a bare stack trace.
//  2. Every `/_next/static/**` request 404ing — the standalone server reads
//     assets from `.next/standalone/.next/static`, which Next does NOT create.
//     `npm run build` copies it via the `postbuild` lifecycle hook, but any
//     other path into the build (e.g. `npx next build`, which is what this
//     wrapper previously ran) skips that hook and ships a page with no JS.
//  3. Serving code that is older than the tree — `npm start` used to die on a
//     missing build and otherwise happily launch a stale one, so an edited
//     `src/` looked like "my change did nothing".
//
// Handled here: rebuild when the build is older than the sources, always re-run
// the asset copy, and never do either while a server is live on this port —
// `<distDir>/standalone` is that server's own working directory and `next build`
// deletes it (EBUSY on Windows, a crashed instance everywhere else). A stale
// build behind a live port is therefore a refusal with the fix in its message.
//
// All child processes go through scripts/spawn.mjs, which deliberately avoids
// `shell: true` — see the header comment there for the "'C:\Program' is not
// recognized" / DEP0190 bug this prevents.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { run } from "./spawn.mjs";
import { resolvePort, withPortEnv, portFlagFromArgv } from "./server-port.mjs";
import { resolveDistDir, wantsSandbox, assertNotProductionPort } from "./dist-dir.mjs";
import { isBuildStale, portOccupied } from "./build-state.mjs";

const argv = process.argv.slice(2);

// `--sandbox` serves .next-sandbox, leaving the production instance on its own
// directory. Must be resolved before anything reads NEXT_DIST_DIR below.
process.env.NEXT_DIST_DIR = resolveDistDir(argv).distDir;

// `--port N` is a wrapper-only flag: resolvePort() reads env/.env (and this repo's
// .env pins PORT=20128), so without translating it here a sandbox run serves on
// the production port and shadows the live instance.
const fromFlag = portFlagFromArgv(argv);
if (fromFlag) process.env.PORT = String(fromFlag);

const projectRoot = process.cwd();
const distDir = process.env.NEXT_DIST_DIR;
const buildDir = resolve(projectRoot, distDir);
const standaloneDir = resolve(buildDir, "standalone");
const serverPath = resolve(standaloneDir, "custom-server.js");
const copyScript = resolve(projectRoot, "scripts", "copy-standalone-assets.mjs");
const port = assertNotProductionPort(resolvePort(), { sandbox: wantsSandbox(argv) });

// Port already serving: never rebuild/copy into a live tree (EBUSY/crash). Also avoids EADDRINUSE.
// ponytail: if you meant to deploy new code, use sandbox then authorized restart.
if (await portOccupied(port)) {
  console.log(`[9router] Port ${port} is already in use (server running). Nothing to start.\n` +
    `  To deploy new code safely:\n` +
    `    npm run build -- --sandbox && node scripts/start-server.mjs --sandbox --port 20127\n` +
    `  Then restart 20128 via the authorized maintenance flow (do NOT kill the port).`);
  process.exit(0);
}

// ponytail: clean sandbox dist on start (user-requested); port-free confirmed above. Upgrade: --no-clean.
if (wantsSandbox(argv) && existsSync(buildDir)) {
  rmSync(buildDir, { recursive: true, force: true });
  console.log(`[9router] cleaned ${distDir}`);
}

/** The standalone tree is only servable with assets + the wrapper present. */
function assetsMissing() {
  return (
    !existsSync(serverPath) ||
    !existsSync(resolve(standaloneDir, distDir, "static"))
  );
}

// Rebuild when sources are newer than the build, or when the standalone tree is
// out of sync (a build completed but standalone output/copy didn't). Copying
// assets alone is not enough when BUILD_ID differs — server code is stale too.
function standaloneOutOfSync() {
  const distId = resolve(buildDir, "BUILD_ID");
  const standaloneId = resolve(standaloneDir, distDir, "BUILD_ID");
  if (!existsSync(distId) || !existsSync(standaloneId)) return false;
  try {
    return readFileSync(distId, "utf8").trim() !== readFileSync(standaloneId, "utf8").trim();
  } catch {
    return false;
  }
}

// ponytail: building/copying into a live prod standalone rmdirs its cwd (EBUSY/crash). Refuse when prod port owns it.
// Upgrade: move prod to a release dir separate from build output.
async function prodTreeInUse() {
  if (wantsSandbox(argv) || distDir !== ".next") return 0;
  for (const p of [port, 20128]) { if (await portOccupied(p)) return p; }
  return 0;
}

const stale = isBuildStale({ projectRoot, distDir });
const outOfSync = standaloneOutOfSync();
if (stale || outOfSync) {
  const inUse = await prodTreeInUse();
  if (inUse) {
    const reason = stale ? "older than the sources" : "out of sync with the latest build";
    console.error(
      `\n[9router] The build in ${distDir}/ is ${reason}, but port ${inUse} is taken\n` +
        `  by a running server whose working directory is ${distDir}/standalone — rebuilding here\n` +
        `  would break it (and can fail on Windows with EBUSY).\n` +
        `  Verify the new build on a sandbox:\n` +
        `    npm run build -- --sandbox && node scripts/start-server.mjs --sandbox --port 20127\n` +
        `  Then restart the 20128 instance via your authorized maintenance flow.\n`
    );
    process.exit(1);
  }
  console.log(stale
    ? `[9router] build is older than the sources — rebuilding in ${distDir}/ …`
    : `[9router] standalone build out of sync — rebuilding in ${distDir}/ …`);
  // Re-check right before build (belt+suspenders): never rmdir a live prod standalone.
  const inUseNow = await prodTreeInUse();
  if (inUseNow) {
    console.error(`\n[9router] Port ${inUseNow} is in use; refusing to rebuild ${distDir}/. Use --sandbox.`);
    process.exit(1);
  }
  const buildCode = await run(process.execPath, [resolve(projectRoot, "scripts", "build-server.mjs")], withPortEnv(port));
  if (buildCode !== 0) {
    console.error(`\n[9router] Build failed (exit ${buildCode}); refusing to serve.`);
    process.exit(buildCode);
  }
}

// Always ensure the copy ran. `next build` alone leaves static/ out of the
// standalone tree, which is exactly the "page loads but all JS 404s" bug.
if (assetsMissing()) {
  const inUse = await prodTreeInUse();
  if (inUse) {
    console.error(
      `\n[9router] Standalone assets in ${distDir}/ are missing, but port ${inUse} is in use.\n` +
        `  The running server owns ${distDir}/standalone, so touching it would risk breaking it.\n` +
        `  Verify on a sandbox, then restart 20128 via your authorized maintenance flow.\n`
    );
    process.exit(1);
  }
  console.log("[9router] Syncing static assets into the standalone build…");
  const copyCode = await run(process.execPath, [copyScript], withPortEnv(port));
  if (copyCode !== 0) {
    console.error(`\n[9router] Asset copy failed (exit ${copyCode}); the dashboard would serve without JS.`);
    process.exit(copyCode);
  }
}

if (!existsSync(serverPath)) {
  console.error(
    `\n[9router] ${serverPath} is still missing after build + copy.\n` +
      `  The build may have failed silently — run \`npm run build\` and read its output.\n`
  );
  process.exit(1);
}

// If the port is already serving, don't spawn a second instance (EADDRINUSE) and don't touch the live tree.
if (await portOccupied(port)) {
  console.log(`[9router] Port ${port} is already in use — server is already running at http://localhost:${port}`);
  process.exit(0);
}

console.log(`[9router] starting production server on http://localhost:${port}`);
const code = await run(process.execPath, [serverPath], withPortEnv(port));
process.exit(code);
