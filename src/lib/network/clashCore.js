// Mihomo (Clash Meta) core lifecycle for Clash subscription proxy pools.
// The core is downloaded once into <DATA_DIR>/clash, configured with one
// proxy-provider per active clash pool (interval: 3600 = hourly refresh),
// and exposed via its external controller API (127.0.0.1:9090).
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { gunzipSync } from "node:zlib";
import net from "node:net";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { DATA_DIR } from "@/lib/dataDir.js";

// Windows: Node only trusts its bundled roots, so a corporate/proxy CA in the
// OS store makes GitHub and subscription fetches fail with "unable to verify
// the first certificate" (and mihomo never gets downloaded). Merge the system
// store in once, the same way scripts/update-and-start.mjs does.
import { getCACertificates, setDefaultCACertificates } from "node:tls";

if (process.platform === "win32" && typeof getCACertificates === "function") {
  try { setDefaultCACertificates([...getCACertificates("default"), ...getCACertificates("system")]); } catch { /* ignore */ }
}

export const CLASH_GROUP_NAME = "POOL";
const CONTROLLER_HOST = "127.0.0.1";
const DEFAULT_CONTROLLER_PORT = 9090;
const CONTROLLER_SECRET = crypto.randomBytes(16).toString("hex");
const MIHOMO_VERSION = "1.19.35";
const CONTROLLER_TIMEOUT_MS = 20000;

const BIN_DIR = path.join(DATA_DIR, "clash");
const BIN_PATH = path.join(BIN_DIR, process.platform === "win32" ? "mihomo.exe" : "mihomo");
const PID_FILE = path.join(BIN_DIR, "core.pid");

let coreState = null; // { mixedPort }

function sanitizeName(name) {
  return String(name).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function assetUrl() {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : "arm64";
  const ext = process.platform === "win32" ? "zip" : "gz";
  return `https://github.com/MetaCubeX/mihomo/releases/download/v${MIHOMO_VERSION}/mihomo-${os}-${arch}-v${MIHOMO_VERSION}.${ext}`;
}

// Download with fallbacks: explicit proxy -> env proxy -> direct.
// No hardcoded local proxy: a resident mihomo/FlClash on 127.0.0.1:7890 may
// break TLS for public URLs and masks the real error. Opt in via
// NINEROUTER_CLASH_SUBSCRIPTION_PROXY when a proxy is actually needed.
// Caller signal wins; default 30s. Errors aggregate per route for diagnosis.
export async function fetchWithProxyFallback(url, init = {}) {
  const attempt = async (proxyUri) => {
    const dispatcher = proxyUri
      ? new ProxyAgent({ uri: proxyUri, connect: { timeout: 10000 } })
      : undefined;
    try {
      const res = await undiciFetch(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(30000),
        ...(dispatcher ? { dispatcher } : {}),
      });
      if (!res.ok && res.status >= 500) throw new Error(`HTTP ${res.status}`);
      return res;
    } finally {
      try { await dispatcher?.close?.(); } catch { /* ignore */ }
    }
  };

  const routes = [];
  const explicit = (process.env.NINEROUTER_CLASH_SUBSCRIPTION_PROXY || "").trim();
  if (explicit) routes.push(["NINEROUTER_CLASH_SUBSCRIPTION_PROXY", explicit]);
  const envProxy = (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "").trim();
  if (envProxy && envProxy !== explicit) routes.push(["HTTPS_PROXY", envProxy]);
  routes.push(["direct", null]);

  const errors = [];
  for (const [name, route] of routes) {
    try {
      return await attempt(route);
    } catch (error) {
      const cause = error?.cause?.message || error?.cause?.code || "";
      errors.push(`${name}: ${error?.message || String(error)}${cause ? ` (${cause})` : ""}`);
    }
  }
  throw new Error(`subscription fetch failed [${errors.join(" | ") || "no route"}]`);
}

async function ensureBinary() {
  if (fs.existsSync(BIN_PATH)) return BIN_PATH;
  await fs.promises.mkdir(BIN_DIR, { recursive: true });
  const res = await fetchWithProxyFallback(assetUrl());
  if (!res.ok) throw new Error(`mihomo binary download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (process.platform === "win32") {
    const tmp = path.join(BIN_DIR, "mihomo.zip"); // Expand-Archive requires the .zip extension
    await fs.promises.writeFile(tmp, buf);
    await new Promise((resolve, reject) => {
      const child = spawn("powershell", ["-NoProfile", "-Command",
        `Expand-Archive -Path ${JSON.stringify(tmp)} -DestinationPath ${JSON.stringify(BIN_DIR)} -Force`], { shell: process.platform === "win32" });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error("zip extract failed"))));
    });
    const files = fs.readdirSync(BIN_DIR).filter((f) => f.endsWith(".exe") && f.startsWith("mihomo"));
    const extracted = files.find((f) => path.join(BIN_DIR, f) !== BIN_PATH);
    if (!extracted) throw new Error(`no mihomo exe found in ${BIN_DIR}`);
    fs.renameSync(path.join(BIN_DIR, extracted), BIN_PATH);
    try { fs.rmSync(path.join(BIN_DIR, "mihomo.zip"), { force: true }); } catch { /* ignore */ }
  } else {
    const out = gunzipSync(buf);
    await fs.promises.writeFile(BIN_PATH, out);
    fs.chmodSync(BIN_PATH, 0o755);
  }
  return BIN_PATH;
}

function controllerPort() {
  return coreState?.controllerPort || DEFAULT_CONTROLLER_PORT;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

export function buildClashConfig({ subscriptions, secret, mixedPort, controllerPort = DEFAULT_CONTROLLER_PORT }) {
  const lines = [
    `mixed-port: ${mixedPort}`,
    `bind-address: 127.0.0.1`,
    `mode: rule`,
    `log-level: info`,
    `external-controller: 127.0.0.1:${controllerPort}`,
    `secret: ${secret}`,
  ];
  const entries = Object.entries(subscriptions || {});
  if (entries.length > 0) {
    lines.push("proxy-providers:");
    for (const [rawName, url] of entries) {
      const name = sanitizeName(rawName);
      // proxy-providers is a MAP (name -> provider). The list form makes
      // mihomo 1.19.35 die with "cannot unmarshal !!seq into
      // map[string]map[string]interface {}" before the controller binds.
      lines.push(`  ${name}:`);
      lines.push(`    type: http`);
      lines.push(`    url: ${url}`);
      lines.push(`    interval: 3600`);
      lines.push(`    path: ./providers/${name}.yaml`);
      lines.push(`    health-check:`);
      lines.push(`      enable: true`);
      lines.push(`      url: http://www.gstatic.com/generate_204`);
      lines.push(`      interval: 1800`);
    }
    lines.push("proxy-groups:");
    lines.push(`  - name: ${CLASH_GROUP_NAME}`);
    lines.push("    type: select");
    lines.push(`    use: [${entries.map(([n]) => sanitizeName(n)).join(", ")}]`);
    lines.push("rules:");
    lines.push(`  - MATCH,${CLASH_GROUP_NAME}`);
  }
  return lines.join("\n") + "\n";
}

function readCoreLogTail(maxChars = 800) {
  try {
    const p = path.join(BIN_DIR, "core.log");
    if (!fs.existsSync(p)) return "";
    const s = fs.readFileSync(p, "utf8");
    return s.slice(-maxChars).trim();
  } catch { return ""; }
}

async function waitForController(port, child, timeoutMs = CONTROLLER_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let exited = null;
  const onExit = (code, signal) => { exited = { code, signal }; };
  child?.once?.("exit", onExit);
  try {
    while (Date.now() < deadline) {
      if (exited) {
        const tail = readCoreLogTail();
        throw new Error(`mihomo exited before controller ready (code=${exited.code} signal=${exited.signal || ""})${tail ? ` | log: ${tail}` : ""}`);
      }
      try {
        const res = await fetch(`http://${CONTROLLER_HOST}:${port}/version`, {
          headers: { Authorization: `Bearer ${CONTROLLER_SECRET}` },
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) return;
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    const tail = readCoreLogTail();
    throw new Error(`mihomo external controller did not become ready on 127.0.0.1:${port}${exited ? ` (exited code=${exited.code})` : ""}${tail ? ` | log: ${tail}` : ""}`);
  } finally {
    child?.off?.("exit", onExit);
  }
}

// A core left behind by a previous server process still owns port 9090, so a
// fresh spawn could never bind the controller. Kill it by pid file first.
function isOurCore(pid) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
      return /mihomo/i.test(out);
    }
    return /mihomo/.test(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"));
  } catch {
    return false;
  }
}

function killStaleCore() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
    if (Number.isFinite(pid) && pid > 0 && isOurCore(pid)) {
      if (process.platform === "win32") {
        spawn("taskkill", ["/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
      } else {
        process.kill(pid, "SIGKILL");
      }
      execFileSync(process.platform === "win32" ? "cmd" : "sh", process.platform === "win32" ? ["/c", "timeout /t 1 /nobreak >nul"] : ["-c", "sleep 1"], { windowsHide: true });
    }
  } catch { /* no pid file / not running */ }
  try { fs.rmSync(PID_FILE, { force: true }); } catch { /* ignore */ }
}

async function startCore(subscriptions) {
  const bin = await ensureBinary();
  killStaleCore();
  const mixedPort = await getFreePort();
  const controllerPortValue = await getFreePort();
  // avoid rare collision
  if (controllerPortValue === mixedPort) { /* re-roll */ }
  coreState = { mixedPort, controllerPort: controllerPortValue };
  await fs.promises.mkdir(path.join(BIN_DIR, "providers"), { recursive: true });
  const configPath = path.join(BIN_DIR, "config.yaml");
  await fs.promises.writeFile(configPath, buildClashConfig({ subscriptions, secret: CONTROLLER_SECRET, mixedPort, controllerPort: controllerPortValue }));
  // File-backed stdio (not a pipe): a pipe owned by this process dies with it,
  // taking the core down; the log file keeps the core alive across restarts.
  const logFd = fs.openSync(path.join(BIN_DIR, "core.log"), "a");
  const child = spawn(bin, ["-f", configPath], { cwd: BIN_DIR, stdio: ["ignore", logFd, logFd], detached: process.platform !== "win32" });
  fs.closeSync(logFd);
  child.on("error", () => {});
  child.on("exit", () => {
    if (coreState && coreState.child === child) coreState = null;
  });
  child.unref?.();
  try { fs.writeFileSync(PID_FILE, String(child.pid || "")); } catch { /* ignore */ }
  try {
    await waitForController(controllerPortValue, child);
  } catch (error) {
    coreState = null;
    try { child.kill(); } catch { /* ignore */ }
    throw error;
  }
  coreState = { mixedPort, controllerPort: controllerPortValue, subscriptions, child };
  return coreState;
}

function sameSubscriptions(a = {}, b = {}) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

let coreStarting = null;

// subscriptions: { providerName: subscriptionUrl }
// Starts the core, or restarts it when the subscription set changed.
// Concurrent callers share one start (a second spawn could never bind the
// controller port).
export async function ensureClashCore(subscriptions) {
  const subs = subscriptions || {};
  if (coreState && sameSubscriptions(coreState.subscriptions, subs)) return coreState;
  if (coreStarting) {
    await coreStarting.catch(() => {});
    if (coreState && sameSubscriptions(coreState.subscriptions, subs)) return coreState;
  }
  coreStarting = (async () => {
    if (coreState) {
      try { coreState.child?.kill(); } catch { /* already gone */ }
      coreState = null;
      await new Promise((r) => setTimeout(r, 500));
    }
    return startCore(subs);
  })();
  try {
    return await coreStarting;
  } finally {
    coreStarting = null;
  }
}

export async function getClashCoreState() {
  return coreState;
}

async function controllerFetch(path, init = {}) {
  const url = `http://${CONTROLLER_HOST}:${controllerPort()}${path}`;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${CONTROLLER_SECRET}` };
  const res = await fetch(url, { ...init, headers });
  if (!res.ok) throw new Error(`controller ${init.method || "GET"} ${path} failed: ${res.status}`);
  if (res.status === 204) return null;
  return res.json();
}

export async function listClashProxies() {
  return controllerFetch("/proxies");
}

export async function testClashGroupDelays(group = CLASH_GROUP_NAME, { url = "http://www.gstatic.com/generate_204", timeoutMs = 5000 } = {}) {
  // The delay endpoint requires an explicit probe url on current mihomo builds.
  const query = `?url=${encodeURIComponent(url)}&timeout=${timeoutMs}`;
  return controllerFetch(`/group/${encodeURIComponent(group)}/delay${query}`);
}

export async function selectClashProxy(name) {
  return controllerFetch(`/proxies/${encodeURIComponent(CLASH_GROUP_NAME)}`, {
    method: "PUT",
    body: JSON.stringify({ name }),
  });
}

// All proxies with a measured delay, sorted by delay (fastest first).
// The group delay endpoint can answer 504 when one probe is slow; the core's
// own health-check history (same 30-min interval) is then the source of truth.
export async function fetchClashNodeList() {
  let nodes = null;
  try {
    const delays = await testClashGroupDelays(CLASH_GROUP_NAME);
    nodes = Object.entries(delays || {}).map(([name, delay]) => ({ name, delay, alive: Number.isFinite(delay) }));
  } catch { /* fall back below */ }

  if (nodes) {
    // The delay probe answers for every node, including ones the core's own
    // health check marked dead; a dead node stays out of the order.
    const proxies = await controllerFetch("/proxies").catch(() => null);
    if (proxies) {
      nodes = nodes.map((node) => {
        const entry = proxies[node.name];
        if (entry && entry.alive === false) return { ...node, alive: false, delay: null };
        return node;
      });
    }
  }

  if (!nodes) {
    // Provider health-check history: [{ name, alive, history: [{ delay }] }].
    const data = await controllerFetch("/providers/proxies");
    const providers = Object.values(data?.providers || {}).filter((p) => p && p.name !== "default");
    const seen = new Set();
    nodes = [];
    for (const provider of providers) {
      for (const entry of Array.isArray(provider.proxies) ? provider.proxies : []) {
        if (!entry?.name || seen.has(entry.name)) continue;
        seen.add(entry.name);
        const history = Array.isArray(entry.history) ? entry.history : [];
        const delay = history.length ? Number(history[history.length - 1]?.delay) : null;
        const alive = entry.alive === true && Number.isFinite(delay) && delay > 0;
        nodes.push({ name: entry.name, delay: alive ? delay : null, alive });
      }
    }
  }

  nodes.sort((a, b) => (a.delay ?? Infinity) - (b.delay ?? Infinity));
  return nodes;
}

// Iterate alive nodes in latency order; advance() switches the group selector
// to the next selectable node. Returns false when the list is exhausted.
// selectFn is injectable so the ordering logic is testable without a core.
export function createClashNodeAdvance(nodes, selectFn = selectClashProxy) {
  const alive = (nodes || [])
    .filter((n) => n && n.alive === true)
    .sort((a, b) => (a.delay ?? Infinity) - (b.delay ?? Infinity));
  let idx = -1;
  return {
    nodeOrder: alive.map((n) => n.name),
    advance: async () => {
      while (idx + 1 < alive.length) {
        idx += 1;
        try {
          await selectFn(alive[idx].name);
          return true;
        } catch { /* node gone upstream - try the next one */ }
      }
      return false;
    },
  };
}

// Egress config for a clash pool: tunnel URL through the core's mixed port,
// plus a node advance closure over the pool's stored nodes (sorted by
// delay, alive only).
export function getClashEgressConfig(pool) {
  const advance = createClashNodeAdvance((pool && pool.nodes) || []);
  // No alive node -> no egress: mihomo would fall back to its COMPATIBLE entry
  // and dial the target directly, leaking the real IP past a strict pool.
  const usable = advance.nodeOrder.length > 0;
  return {
    tunnelUrl: coreState && usable ? `http://127.0.0.1:${coreState.mixedPort}` : null,
    nodeOrder: advance.nodeOrder,
    advance: advance.advance,
  };
}
