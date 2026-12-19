import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { getWritableDataDir } from "../utils/writableDataDir.js";

const PORT = Number(process.env.OPENCODE_FREE_BRIDGE_PORT || 20135);
const HOST = process.env.OPENCODE_FREE_BRIDGE_HOST || "0.0.0.0";

// ---- Bun resolution & auto-install -----------------------------------
// The sidecar must run on Bun: upstream's free-tier gate inspects the TLS
// ClientHello fingerprint, and only the compiled Bun binary reproduces the
// OpenCode CLI transport. `npm install -g bun` drops bun shims (.cmd/.ps1/
// extensionless) onto PATH, which Node's spawn() cannot execute on Windows —
// probe the real bun.exe instead. If nothing is found, attempt one
// auto-install so the bridge comes up without manual setup.
const IS_WIN = process.platform === "win32";
const BUN_EXE = IS_WIN ? "bun.exe" : "bun";

// Direct download fallback. Other machines routinely have no npm on the server's
// PATH (portable node, stripped image) or a global prefix that needs admin, and
// bun.sh / github.com are unreachable where only the mirrors work — the same
// mirrors the release updater already downloads a 95MB artifact through.
const BUN_VERSION = "1.4.5"; // pinned: the upstream gate's ClientHello is version-sensitive
const BUN_DOWNLOAD_BASES = [
  "https://gh-proxy.com/https://github.com/",
  "https://ghproxy.net/https://github.com/",
  "https://github.com/",
];

function bunAssetName() {
  const os_ = IS_WIN ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  return `bun-${os_}-${process.arch === "arm64" ? "aarch64" : "x64"}`;
}

function bunRuntimeDir() {
  return path.join(getWritableDataDir(), "runtime", "bun");
}

let bunBinCache;          // resolved executable path, or null when unavailable
let bunInstallPromise = null;

// npm's global prefix is machine-specific (nvm-windows, a portable node, an
// admin-installed node or an .npmrc `prefix` all move it off %APPDATA%\npm),
// so candidates cannot be hardcoded. Ask npm — and reach it through the shim
// that sits beside the running node, because a spawned server's PATH is not
// guaranteed to contain npm (and a portable node may have no npm on PATH).
function npmCmd() {
  const beside = path.join(path.dirname(process.execPath), IS_WIN ? "npm.cmd" : "npm");
  return existsSync(beside) ? beside : IS_WIN ? "npm.cmd" : "npm";
}

function npmSync(args) {
  const cmd = npmCmd();
  try {
    if (IS_WIN) {
      // .cmd is a batch shim Node cannot spawn directly; the quoted string
      // form runs it through the shell and survives "C:\Program Files\nodejs".
      // args are fixed literals (no user input), so this is not an injection
      // surface, and it sidesteps the deprecated execFileSync(args + shell) path.
      return execFileSync(`"${cmd}" ${args.join(" ")}`, [], {
        encoding: "utf8",
        shell: true,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        timeout: 120000,
      }).trim();
    }
    return execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 120000,
    }).trim();
  } catch {
    return "";
  }
}

let rootsCache = null;
function npmGlobalRoots() {
  if (rootsCache) return rootsCache;
  const roots = [npmSync(["root", "-g"])];
  const prefix = npmSync(["prefix", "-g"]);
  if (prefix) roots.push(IS_WIN ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules"));
  rootsCache = [...new Set(roots.filter(Boolean))];
  return rootsCache;
}

function bunCandidates(roots) {
  if (process.env.OPENCODE_BUN_BIN) return [process.env.OPENCODE_BUN_BIN];
  const list = [
    path.join(bunRuntimeDir(), bunAssetName(), BUN_EXE), // our own verified download
    path.join(os.homedir(), ".bun", "bin", BUN_EXE),
  ];
  if (process.env.BUN_INSTALL) list.push(path.join(process.env.BUN_INSTALL, "bin", BUN_EXE));
  if (IS_WIN && process.env.APPDATA) {
    list.push(path.join(process.env.APPDATA, "npm", "node_modules", "bun", "bin", BUN_EXE));
  }
  for (const root of roots || npmGlobalRoots()) list.push(path.join(root, "bun", "bin", BUN_EXE));
  return list;
}

// Last resort for non-default installs: walk PATH and probe the npm module
// layout, then the bare <dir>\bun.exe copy npm leaves at the prefix root (that
// copy can lag a major version behind — the gate's ClientHello is
// version-sensitive).
function bunFromPath() {
  if (!IS_WIN) return null;
  for (const d of String(process.env.PATH || "").split(";").filter(Boolean)) {
    for (const rel of [path.join("node_modules", "bun", "bin", "bun.exe"), "bun.exe"]) {
      const candidate = path.join(/* turbopackIgnore: true */ d, rel);
      if (existsSync(/* turbopackIgnore: true */ candidate)) return candidate;
    }
  }
  return null;
}

export function resolveBunBinSync() {
  for (const c of bunCandidates()) {
    if (existsSync(/* turbopackIgnore: true */ c)) return c;
  }
  const fromPath = bunFromPath();
  if (fromPath) return fromPath;
  return IS_WIN ? null : "bun"; // non-win: let spawn resolve via PATH
}

function bunRuns(bin) {
  return new Promise((resolve) => {
    try {
      const p = spawn(bin, ["--version"], { stdio: "ignore" });
      p.on("error", () => resolve(false));
      p.on("exit", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

// npm blocks the bun postinstall under allowScripts/ignore-scripts, and that
// postinstall is what downloads the actual binary — run the package's own
// install.js directly for every global root we know about.
function runBunInstallScripts() {
  for (const root of npmGlobalRoots()) {
    const dir = path.join(root, "bun");
    const installJs = path.join(dir, "install.js");
    if (!existsSync(installJs)) continue;
    try {
      execFileSync(process.execPath, [installJs], {
        stdio: "ignore",
        cwd: dir,
        windowsHide: true,
        timeout: 300000,
      });
    } catch {}
  }
}

// A machine with no npm at all (portable node, stripped image): bun's own
// installer needs neither npm nor a global prefix, and lands in ~/.bun/bin,
// which is already a candidate above.
function runBunOfficialInstaller() {
  try {
    if (IS_WIN) {
      execFileSync("powershell.exe", [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "[Net.ServicePointManager]::SecurityProtocol='Tls12'; irm bun.sh/install.ps1 | iex",
      ], { stdio: "ignore", windowsHide: true, timeout: 300000 });
    } else {
      execFileSync("bash", ["-c", "curl -fsSL https://bun.sh/install | bash"], {
        stdio: "ignore",
        timeout: 300000,
      });
    }
  } catch {}
}

function extractZip(zip, dir) {
  // bsdtar (Windows 10+, macOS) reads zip; GNU tar does not, so try unzip too.
  for (const [cmd, args] of [["tar", ["-xf", zip, "-C", dir]], ["unzip", ["-o", "-q", zip, "-d", dir]]]) {
    try {
      execFileSync(cmd, args, { stdio: "ignore", windowsHide: true, timeout: 120000 });
      return true;
    } catch {}
  }
  return false;
}

export async function downloadBun() {
  const asset = bunAssetName();
  const file = `${asset}.zip`;
  const rel = `oven-sh/bun/releases/download/bun-v${BUN_VERSION}/`;
  const dir = bunRuntimeDir();
  let expected = "";
  try {
    mkdirSync(dir, { recursive: true });
    for (const base of BUN_DOWNLOAD_BASES) {
      try {
        if (!expected) {
          const sum = await fetch(base + rel + "SHASUMS256.txt", { signal: AbortSignal.timeout(60000) });
          if (!sum.ok) continue;
          const line = (await sum.text()).split("\n").find((l) => l.trim().endsWith(file));
          expected = (line || "").split(/\s+/)[0].toLowerCase();
        }
        if (!/^[0-9a-f]{64}$/.test(expected)) continue;
        console.log(`[opencode-free-bridge] downloading ${file} via ${new URL(base).host}…`);
        const res = await fetch(base + rel + file, { signal: AbortSignal.timeout(600000) });
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (crypto.createHash("sha256").update(buf).digest("hex") !== expected) {
          console.warn(`[opencode-free-bridge] ${file} checksum mismatch from ${new URL(base).host}`);
          continue;
        }
        const zip = path.join(dir, file);
        writeFileSync(zip, buf);
        const extracted = extractZip(zip, dir);
        rmSync(zip, { force: true });
        const bin = path.join(dir, asset, BUN_EXE);
        if (extracted && existsSync(/* turbopackIgnore: true */ bin) && (await bunRuns(bin))) return bin;
      } catch (e) {
        console.warn(`[opencode-free-bridge] ${file} from ${new URL(base).host} failed: ${e.message}`);
      }
    }
  } catch (e) {
    console.warn(`[opencode-free-bridge] bun download failed: ${e.message}`);
  }
  return null;
}

async function installBun() {
  npmSync(["install", "-g", "bun"]);
  runBunInstallScripts();
  let bin = resolveBunBinSync();
  if (bin && (await bunRuns(bin))) return bin;
  bin = await downloadBun();
  if (bin) return bin;
  runBunOfficialInstaller();
  return resolveBunBinSync();
}

let bunRetryAfter = 0; // a failed install must not poison the process (boot has no network yet, slow mirror, …)

async function ensureBun() {
  if (bunBinCache) return bunBinCache;
  if (Date.now() < bunRetryAfter) return null;
  let bin = resolveBunBinSync();
  if (bin && (await bunRuns(bin))) {
    bunBinCache = bin;
    return bin;
  }
  if (!bunInstallPromise) {
    bunInstallPromise = installBun()
      .then(async (installed) => (installed && (await bunRuns(installed)) ? installed : null))
      .catch(() => null)
      .finally(() => { bunInstallPromise = null; });
  }
  bin = await bunInstallPromise;
  if (bin) bunBinCache = bin;
  else bunRetryAfter = Date.now() + 10 * 60 * 1000; // one install attempt per 10min, not per request
  return bin;
}

let active = null;
let starting = null;

function sidecarPath() {
  return path.join(process.cwd(), "scripts", "opencode-free-bridge", "server.js");
}

export function isOpencodeFreeBridgeProvider(provider) {
  return provider === "opencode-free-v2" || provider === "ocfv2";
}

export function getOpencodeFreeBridgeBaseUrl() {
  // Clients reach the loopback bind even when the sidecar binds 0.0.0.0.
  return `http://127.0.0.1:${PORT}/v1`;
}

function ping() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/health`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(2000, () => { req.destroy(); resolve(false); });
  });
}

let syncedEgress = null;
let syncedRelay = null;

/**
 * Install the provider's proxy on the sidecar, where the request to
 * opencode.ai actually leaves from. Pointing 9router's own proxy at the
 * loopback hop instead only wraps a call to 127.0.0.1, and the real egress
 * stays direct. One POST per change; the sidecar persists it.
 */
export async function syncBridgeEgress(proxyUrl, relayUrl = "") {
  const next = proxyUrl || "";
  const nextRelay = relayUrl || "";
  if (next === syncedEgress && nextRelay === syncedRelay) return true;
  if (!(await ensureOpencodeFreeBridge())) return false;
  const res = await fetch(`http://127.0.0.1:${PORT}/api/proxy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: next, relayUrl: nextRelay }),
  }).catch(() => null);
  if (!res?.ok) {
    console.warn(`[opencode-free-bridge] egress sync failed (${res?.status ?? "network"})`);
    return false;
  }
  syncedEgress = next;
  syncedRelay = nextRelay;
  return true;
}

export async function ensureOpencodeFreeBridge() {
  if (active) return active;
  if (starting) return starting;
  if (await ping()) {
    active = { port: PORT };
    return active;
  }
  starting = new Promise((resolve) => {
    const spawnBun = async () => {
      const bin = await ensureBun();
      if (!bin) {
        console.warn(
          "[opencode-free-bridge] Bun not found and auto-install failed. Install it: npm install -g bun (or https://bun.sh)"
        );
        return null;
      }
      const child = spawn(/* turbopackIgnore: true */ bin, [sidecarPath()], {
        cwd: process.cwd(),
        // ponytail: sidecar self-update would overwrite the runtime relay sync patch; freeze this spawned copy only.
        env: { ...process.env, PORT: String(PORT), HOST, AUTO_UPDATE: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      return child;
    };
    spawnBun().then((child) => {
      if (!child) {
        starting = null;
        resolve(null);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => finish(new Error("opencode-free-bridge did not report ready")), 20000);
      function finish(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try { child.kill("SIGKILL"); } catch {}
          starting = null;
          console.warn(`[opencode-free-bridge] ${err.message}`);
          resolve(null);
          return;
        }
        active = { child, port: PORT };
        starting = null;
        resolve(active);
      }
      child.stdout.on("data", (chunk) => {
        if (String(chunk).includes("listening on")) finish(null);
      });
      child.stderr.on("data", (chunk) => {
        // keep last lines; do not fail on stderr alone
      });
      child.on("error", (e) => finish(new Error(`spawn failed: ${e.message}`)));
      child.on("exit", (code, signal) => {
        if (!settled) finish(new Error(`sidecar exited (${code ?? signal})`));
        else if (active?.child === child) active = null;
      });
    });
  });
  // Also poll health in case stdout missed
  const result = await starting;
  if (!result) {
    // retry health once
    if (await ping()) {
      active = { port: PORT };
      return active;
    }
  }
  return result;
}

// Best-effort startup at module load (server side only).
if (typeof process !== "undefined" && process.versions?.node) {
  ensureOpencodeFreeBridge().catch(() => {});
}

for (const ev of ["exit", "beforeExit"]) process.on(ev, () => {
  if (active?.child) try { active.child.kill("SIGKILL"); } catch {}
});
process.on("SIGTERM", () => { if (active?.child) try { active.child.kill("SIGKILL"); } catch {} });
process.on("SIGINT", () => { if (active?.child) try { active.child.kill("SIGKILL"); } catch {} });
