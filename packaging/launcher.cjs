// Entry point embedded in 9router.exe (Node SEA). Double-click = serve the current
// release on 20128 and pull a newer one in the background.
//
// ponytail: the exe only dispatches. Download, sha256 check, extraction, alias
// materialization and the update itself stay in scripts/update-and-start.mjs, so the
// exe, a source checkout and the CLI share one code path.

const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { dirname, join } = require("node:path");

const root = dirname(process.execPath);
const nodeExe = join(root, "runtime", "node.exe");
const bunExe = join(root, "runtime", "bun.exe");
const launcherScript = join(root, "scripts", "update-and-start.mjs");
const args = process.argv.slice(2); // SEA: argv[0] and argv[1] are both the exe path

function stop(message) {
  console.error("[9router] " + message);
  if (!process.stdin.isTTY) process.exit(1);
  // double-clicked: leave the window readable instead of vanishing
  console.error("[9router] press Enter to close");
  setTimeout(() => process.exit(1), 30000).unref();
  process.stdin.once("data", () => process.exit(1));
}

if (!existsSync(nodeExe)) stop("runtime/node.exe is missing beside 9router.exe — re-extract the zip");
if (!existsSync(launcherScript)) stop("scripts/update-and-start.mjs is missing beside 9router.exe — re-extract the zip");

const portFlag = args.includes("--port") ? args[args.indexOf("--port") + 1] : "";
const port = Number(portFlag) || Number((args.find((a) => a.startsWith("--port=")) || "").slice(7)) || Number(process.env.PORT) || 20128;
// --skip-pull is update-and-start's offline mode: serve the bundled release, no network.
const noUpdate = args.includes("--no-update") || process.env.NINEROUTER_NO_AUTO_UPDATE === "1";

const child = spawn(
  nodeExe,
  // --no-update is ours; update-and-start.mjs rejects unknown flags
  [launcherScript, noUpdate ? "--skip-pull" : "--background-update", ...args.filter((a) => a !== "--no-update")],
  {
    cwd: root,
    stdio: "inherit",
    // Without this the OpenCode free lane looks for `bun` on PATH.
    env: existsSync(bunExe) ? { ...process.env, OPENCODE_BUN_BIN: process.env.OPENCODE_BUN_BIN || bunExe } : process.env,
  },
);

// A double-click should land in the dashboard, not on a console line to copy.
(async () => {
  for (let i = 0; i < 240 && child.exitCode === null; i++) {
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/api/health", { signal: AbortSignal.timeout(1000) });
      if (response.ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  if (child.exitCode !== null) return;
  spawn("cmd.exe", ["/c", "start", "", "http://localhost:" + port + "/dashboard"], {
    stdio: "ignore",
    windowsHide: true,
    detached: true,
  }).unref();
})();

child.on("exit", (code) => process.exit(code === null ? 1 : code));
