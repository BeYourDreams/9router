// Entry point embedded in 9router.exe (Node SEA). Double-click = serve the current
// release on 20128 and pull a newer one in the background.
//
// ponytail: the exe only dispatches. Download, sha256 check, extraction, alias
// materialization and the update itself stay in scripts/update-and-start.mjs, so the
// exe, a source checkout and the CLI share one code path.

const { spawn, execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { dirname, join } = require("node:path");

const root = dirname(process.execPath);
const nodeExe = join(root, "runtime", "node.exe");
const bunExe = join(root, "runtime", "bun.exe");
const mihomoExe = join(root, "runtime", "mihomo.exe");
const launcherScript = join(root, "scripts", "update-and-start.mjs");
const args = process.argv.slice(2); // SEA: argv[0] and argv[1] are both the exe path
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_NAME = "9Router";

function stop(message, code = 1) {
  console.error("[9router] " + message);
  // ponytail: always keep console readable on error (double-click may have no TTY); 30s timeout avoids hanging automation. Ceiling: keeps a dead window; upgrade: log file.
  console.error("[9router] press Enter to close");
  setTimeout(() => process.exit(code), 30000).unref();
  try { process.stdin.resume(); process.stdin.once("data", () => process.exit(code)); } catch { process.exit(code); }
}

// ponytail: reg.exe is the native per-user autostart knob; ceiling is a console window on login (upgrade: GUI-subsystem wrapper).
function reg(regArgs) { return execFileSync("reg.exe", regArgs, { encoding: "utf8", windowsHide: true }); }
function autostartCommand() { return `"${process.execPath}" --no-browser`; }
if (args.includes("--install-autostart") || args.includes("--enable-autostart")) {
  reg(["add", RUN_KEY, "/v", RUN_NAME, "/t", "REG_SZ", "/d", autostartCommand(), "/f"]);
  console.log("[9router] autostart enabled: " + autostartCommand());
  process.exit(0);
}
if (args.includes("--remove-autostart") || args.includes("--disable-autostart") || args.includes("--uninstall-autostart")) {
  try { reg(["delete", RUN_KEY, "/v", RUN_NAME, "/f"]); console.log("[9router] autostart disabled"); }
  catch { console.log("[9router] autostart was not enabled"); }
  process.exit(0);
}
if (args.includes("--autostart-status")) {
  try { console.log(reg(["query", RUN_KEY, "/v", RUN_NAME]).trim()); }
  catch { console.log("[9router] autostart: disabled"); }
  process.exit(0);
}

if (!existsSync(nodeExe)) stop("runtime/node.exe is missing beside 9router.exe — re-extract the zip");
if (!existsSync(launcherScript)) stop("scripts/update-and-start.mjs is missing beside 9router.exe — re-extract the zip");

const portFlag = args.includes("--port") ? args[args.indexOf("--port") + 1] : "";
// update-and-start.mjs runs in a child process: its process.title never reaches this console,
// so the title set here is the one the user sees. Tag = the bundled release folder name.
try {
  const releasesDir = join(root, ".releases");
  const tag = require("node:fs").readFileSync(join(releasesDir, ".current"), "utf8").trim();
  if (tag) {
    let stamp = "";
    try { stamp = require("node:fs").readFileSync(join(releasesDir, ".updated-at"), "utf8").trim(); } catch {}
    process.title = "9Router " + tag + (stamp ? " | updated " + stamp : "");
  }
} catch {}
const port = Number(portFlag) || Number((args.find((a) => a.startsWith("--port=")) || "").slice(7)) || Number(process.env.PORT) || 20128;
// --skip-pull is update-and-start's offline mode: serve the bundled release, no network.
// 9router.config.json beside the exe. Read once here for the flags; the child
// (update-and-start.mjs) re-reads it when arming the update timer, so edits are hot.
// Missing file => write the commented template so there is something to edit.
const { readConfig: readAppConfig, ensureConfig, configPath: configPathOf } = require(join(root, "scripts", "appConfig.cjs"));
const fs = require("node:fs");
let template;
try { template = fs.readFileSync(join(root, "scripts", "9router.config.template.json"), "utf8"); }
catch { try { template = fs.readFileSync(join(root, "9router.config.json"), "utf8"); } catch {} }
if (template) ensureConfig(root, template);
const appConfig = readAppConfig(root);
// version: fill from the bundled .releases/.current marker if left empty
if (!appConfig.version) {
  try {
    const version = fs.readFileSync(join(root, ".releases", ".current"), "utf8").trim();
    if (version) {
      appConfig.version = version;
      fs.writeFileSync(configPathOf(root), JSON.stringify(appConfig, null, 2) + "\n", "utf8");
    }
  } catch {}
}
const noUpdate = args.includes("--no-update") || process.env.NINEROUTER_NO_AUTO_UPDATE === "1" || !appConfig.autoUpdate;
const noBrowser = args.includes("--no-browser") || process.env.NINEROUTER_NO_BROWSER === "1" || !appConfig.openBrowser;

const child = spawn(
  nodeExe,
  // --no-update/--no-browser are ours; update-and-start.mjs rejects unknown flags
  [launcherScript, noUpdate ? "--skip-pull" : "--background-update", ...args.filter((a) => a !== "--no-update" && a !== "--no-browser")],
  {
    cwd: root,
    stdio: "inherit",
    // Without this the OpenCode free lane looks for `bun` on PATH.
    env: {
      ...process.env,
      NINEROUTER_LAUNCHER_PID: String(process.pid),
      ...(existsSync(bunExe) ? { OPENCODE_BUN_BIN: process.env.OPENCODE_BUN_BIN || bunExe } : {}),
      // clashCore.js copies this into <DATA_DIR>/clash/mihomo.exe on demand.
      ...(existsSync(mihomoExe) ? { NINEROUTER_MIHOMO_BIN: process.env.NINEROUTER_MIHOMO_BIN || mihomoExe } : {}),
    },
  },
);

// A double-click should land in the dashboard, not on a console line to copy.
if (!noBrowser) (async () => {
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

child.on("error", (err) => stop("failed to start node: " + err.message));
child.on("exit", (code) => {
  const c = code === null ? 1 : code;
  if (c !== 0) stop("server exited (code " + c + ")", c);
  else process.exit(0);
});
