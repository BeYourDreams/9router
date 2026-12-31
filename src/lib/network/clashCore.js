// Mihomo (Clash Meta) core lifecycle for Clash subscription proxy pools.
// Subscription payloads are fetched by Node (via direct/explicit/env proxy),
// persisted to <DATA_DIR>/clash/providers/*.yaml and handed to mihomo as
// "type: file" proxy-providers. That avoids the mihomo self-egress loop where
// it tries to download its own subscription through its own POOL group.
// The external controller uses a random loopback port (default 9090 in config
// builder only).
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { gunzipSync, inflateRawSync } from "node:zlib";
import net from "node:net";
import os from "node:os";
import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";
import { DATA_DIR } from "@/lib/dataDir.js";

// Windows: Node only trusts its bundled roots, so a corporate/proxy CA in the
// OS store makes GitHub and subscription fetches fail with "unable to verify
// the first certificate" (and mihomo never gets downloaded). Merge the system
// store in once, the same way scripts/update-and-start.mjs does.
import { getCACertificates, setDefaultCACertificates } from "node:tls";

// undici uses its own TLS store (it does not honor setDefaultCACertificates),
// so pass the merged CA bundle explicitly via Agent/ProxyAgent connect options.
// IMPORTANT: derive the platform at runtime via os.platform(), never via
// process.platform — Next/Turbopack builds on Linux fold process.platform into
// a compile-time constant, which stripped this whole block from the Windows
// release bundle and made every subscription fetch fail with
// "unable to verify the first certificate".
const RUNTIME_PLATFORM = os.platform();
let SYSTEM_CA = [];
if (RUNTIME_PLATFORM === "win32" && typeof getCACertificates === "function") {
  try {
    SYSTEM_CA = [...new Set([...getCACertificates("default"), ...getCACertificates("system")])];
    setDefaultCACertificates(SYSTEM_CA);
  } catch { /* ignore */ }
}
// Merging getCACertificates('system') as PEM does not cover all Windows store
// trust anchors (e.g. cross-signed USERTrust/Sectigo chains). Prefer leaving
// verification to Node's built-in --use-system-ca support; keep timeout only.
const TLS_CONNECT = { timeout: 10000 };

export const CLASH_GROUP_NAME = "POOL";
const CONTROLLER_HOST = "127.0.0.1";
const DEFAULT_CONTROLLER_PORT = 9090;
const CONTROLLER_SECRET = crypto.randomBytes(16).toString("hex");
const MIHOMO_VERSION = "1.19.35";
const CONTROLLER_TIMEOUT_MS = 20000;

const BIN_DIR = path.join(DATA_DIR, "clash");
const PROVIDER_DIR = path.join(BIN_DIR, "providers");
// Windows must always spawn a .exe: Node's spawn() appends nothing to a path
// without .exe, so a stale <DATA_DIR>/clash/mihomo (downloaded while DATA_DIR
// pointed to a Unix-style path) fails with ENOENT even though the PE binary is
// valid. Keep the canonical name .exe on Windows and repair legacy files.
const BIN_NAME = RUNTIME_PLATFORM === "win32" ? "mihomo.exe" : "mihomo";
const BIN_PATH = path.join(BIN_DIR, BIN_NAME);
const LEGACY_BIN_PATH = RUNTIME_PLATFORM === "win32" ? path.join(BIN_DIR, "mihomo") : null;
const PID_FILE = path.join(BIN_DIR, "core.pid");
// Optional local override: NINEROUTER_MIHOMO_BIN is set by the exe launcher
// (runtime/mihomo.exe, downloaded like bun at startup) or by an operator.
// The usual fallback is downloading the published mihomo-windows-amd64.exe
// release asset into <DATA_DIR>/clash/mihomo.exe (see ensureBinary + fetchReleaseAsset).
const RELEASE_ASSET_NAME = "mihomo-windows-amd64.exe";
const MIHOMO_ASSET_BASES = [
  "https://gh-proxy.com/https://github.com/",
  "https://ghproxy.net/https://github.com/",
  "https://github.com/",
];
const RELEASE_REPO = process.env.NINEROUTER_MIHOMO_REPO || "BeYourDreams/9router";
const PROVIDER_REFRESH_MS = 30 * 60 * 1000;

let coreState = null; // { mixedPort }

function sanitizeName(name) {
  return String(name).replace(/[^a-zA-Z0-9_-]/g, "_");
}

export function providerFilePath(name) {
  const safe = sanitizeName(name);
  if (!safe) throw new Error("invalid provider name");
  return path.join(PROVIDER_DIR, safe + ".yaml");
}

// Pull the "proxies:" block out of a Clash subscription YAML and write it as a
// file provider payload (plain YAML list of proxy entries). Non-Clash payloads
// (base64 / v2ray / URI list) are kept verbatim so mihomo can still parse them.
export function extractClashProxiesYaml(text) {
  const src = String(text || "");
  const lines = src.split(/\r?\n/);
  const start = lines.findIndex((l) => /^proxies:\s*(?:#.*)?$/.test(l));
  if (start < 0) return src.trim() + "\n";
  const end = lines.findIndex((l, i) => i > start && /^[a-zA-Z_][\w-]*:\s*/.test(l));
  const block = lines.slice(start + 1, end < 0 ? lines.length : end);
  // Keep only the proxy list entries (indented lines + contiguous list items).
  const out = [];
  for (const l of block) {
    if (!l.trim() || /^\s*#/.test(l)) continue;
    if (/^-\s+\S/.test(l) || /^\s+/.test(l)) out.push(l);
    else if (out.length) break;
  }
  if (!out.length) return src.trim() + "\n";
  // mihomo's "type: file" provider expects a map with a top-level "proxies:" key;
  // a bare YAML sequence fails with "cannot unmarshal !!seq into provider.ProxySchema".
  return "proxies:\n" + out.join("\n") + "\n";
}

// Download one subscription URL and persist it to <DATA_DIR>/clash/providers/<name>.yaml.
// Returns { path, bytes, updated } or throws; callers surface the reason in DB.
export async function refreshClashProvider(name, url, { timeoutMs = 20000 } = {}) {
  const res = await fetchWithProxyFallback(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`subscription HTTP ${res.status}`);
  const raw = await res.text();
  if (!raw.trim()) throw new Error("empty subscription");
  const payload = extractClashProxiesYaml(raw);
  const target = providerFilePath(name);
  await fs.promises.mkdir(PROVIDER_DIR, { recursive: true });
  // Atomic replace: the core never reads a half-written provider file.
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.promises.writeFile(tmp, payload, "utf8");
  await fs.promises.rename(tmp, target);
  return { path: target, bytes: Buffer.byteLength(payload), updated: true };
}

// Called after a file provider is refreshed. mihomo does not watch files for
// "type: file" providers; POST /providers/proxies/:name needs to be triggered.
export async function reloadClashProvider(name) {
  const port = coreState?.controllerPort;
  if (!port) return false;
  try {
    const res = await fetch(`http://${CONTROLLER_HOST}:${port}/providers/proxies/${encodeURIComponent(sanitizeName(name))}?force=true`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${CONTROLLER_SECRET}` },
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch { return false; }
}

// Upstream mihomo names Windows assets `mihomo-windows-<arch>-v<ver>.zip`
// (not `mihomo-win32-...gz`), and Linux/macOS assets `.gz`. Keep the OS token
// and extension paired here so no stale build can ever assemble a bogus URL
// like `mihomo-win32-amd64-v1.19.35.gz` (which 404s on every mirror).
function upstreamTarget() {
  const platform = RUNTIME_PLATFORM === "win32" ? "windows" : RUNTIME_PLATFORM;
  const arch = process.arch === "x64" ? "amd64" : process.arch === "arm64" ? "arm64" : "386";
  const ext = RUNTIME_PLATFORM === "win32" ? "zip" : "gz";
  return { platform, arch, ext };
}

function assetUrl() {
  const { platform, arch, ext } = upstreamTarget();
  return `https://github.com/MetaCubeX/mihomo/releases/download/v${MIHOMO_VERSION}/mihomo-${platform}-${arch}-v${MIHOMO_VERSION}.${ext}`;
}

// Resolve an upstream mihomo release asset name across mirrors. Guessing the
// filename can 404 when upstream changes its naming (e.g. go-version suffixes);
// reading the release API picks a real asset for the current version/arch.
async function upstreamAssetPath() {
  const { platform, arch, ext } = upstreamTarget();
  const fallback = path.basename(assetUrl());
  const apiUrls = [
    "https://gh-proxy.com/https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/v" + MIHOMO_VERSION,
    "https://ghproxy.net/https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/v" + MIHOMO_VERSION,
    "https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/v" + MIHOMO_VERSION,
  ];
  for (const apiUrl of apiUrls) {
    try {
      const dispatcher = new Agent({ connect: TLS_CONNECT });
      let r;
      try {
        r = await undiciFetch(apiUrl, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": "9router" }, dispatcher });
      } finally {
        try { await dispatcher.close(); } catch { /* ignore */ }
      }
      if (!r.ok) continue;
      const d = await r.json();
      const names = (Array.isArray(d.assets) ? d.assets : []).map((a) => a.name).filter(Boolean);
      // Prefer the plain versioned asset, then any matching platform/arch build
      // (upstream adds go-version/v1-v3 suffixes), newest first. Never accept a
      // `win32` / `.gz` Windows cross-product that does not exist upstream.
      const exact = `mihomo-${platform}-${arch}-v${MIHOMO_VERSION}.${ext}`;
      const candidates = names.filter((n) =>
        n.startsWith(`mihomo-${platform}-${arch}-`) && n.endsWith(`v${MIHOMO_VERSION}.${ext}`)
      );
      const chosen = candidates.includes(exact) ? exact : candidates[0];
      if (chosen) return chosen;
    } catch { /* next mirror */ }
  }
  return fallback;
}

// Mirrors-first download of an upstream MetaCubeX/mihomo release asset.
// A plain github.com/release/download URL often returns 404 (or is blocked) on
// networks behind a proxy, while gh-proxy.com / ghproxy.net serve the same asset.
// Try every mirror + every proxy route before giving up so a single 404 never
// aborts the download.
async function downloadUpstreamAsset(assetName, { headers = {}, timeoutMs = 60000 } = {}) {
  const urls = MIHOMO_ASSET_BASES.map((base) => base + "MetaCubeX/mihomo/releases/download/v" + MIHOMO_VERSION + "/" + assetName);
  const errors = [];
  for (const url of urls) {
    try {
      const res = await fetchWithProxyFallback(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return { res, url };
      errors.push(`${res.status} (${url})`);
    } catch (error) {
      errors.push(`${error?.message || String(error)} (${url})`);
    }
  }
  throw new Error(`mihomo binary download failed: ${errors.join(" | ")}`);
}

// Download with fallbacks: explicit proxy -> env proxy -> direct.
// No hardcoded local proxy: a resident mihomo/FlClash on 127.0.0.1:7890 may
// break TLS for public URLs and masks the real error. Opt in via
// NINEROUTER_CLASH_SUBSCRIPTION_PROXY when a proxy is actually needed.
// Caller signal wins; default 30s. Errors aggregate per route for diagnosis.
export async function fetchWithProxyFallback(url, init = {}) {
  const attempt = async (proxyUri) => {
    const dispatcher = proxyUri
      ? new ProxyAgent({ uri: proxyUri, connect: TLS_CONNECT })
      : new Agent({ connect: TLS_CONNECT });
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

// Mirrors-first GitHub release asset fetch for the mihomo core. Keeps the 59MB
// binary out of git history and the standalone tarball, while still working where
// github.com is blocked. Try the latest 9router release first (mirrors + direct),
// then fall back to pinned historical release tags that carry the asset.
const MIHOMO_FALLBACK_TAGS = ["v0.6.5.21"];
async function fetchReleaseAsset(name) {
  const apiUrls = [
    "https://gh-proxy.com/https://api.github.com/repos/" + RELEASE_REPO + "/releases/latest",
    "https://ghproxy.net/https://api.github.com/repos/" + RELEASE_REPO + "/releases/latest",
    "https://api.github.com/repos/" + RELEASE_REPO + "/releases/latest",
  ];
  let latestTag = "";
  for (const apiUrl of apiUrls) {
    try {
      const dispatcher = new Agent({ connect: TLS_CONNECT });
      let r;
      try {
        r = await undiciFetch(apiUrl, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": "9router" }, dispatcher });
      } finally {
        try { await dispatcher.close(); } catch { /* ignore */ }
      }
      if (r.ok) {
        const d = await r.json();
        if (Array.isArray(d.assets) && d.assets.some((a) => a.name === name)) { latestTag = d.tag_name; break; }
      }
    } catch { /* next mirror */ }
  }
  const tags = [...(latestTag ? [latestTag] : []), ...MIHOMO_FALLBACK_TAGS];
  const errors = [];
  for (const tag of tags) {
    for (const base of MIHOMO_ASSET_BASES) {
      try {
        const url = base + RELEASE_REPO + "/releases/download/" + encodeURIComponent(tag) + "/" + encodeURIComponent(name);
        const dispatcher = new Agent({ connect: TLS_CONNECT });
        let res;
        try {
          res = await undiciFetch(url, { signal: AbortSignal.timeout(60000), dispatcher });
        } finally {
          try { await dispatcher.close(); } catch { /* ignore */ }
        }
        if (res.ok) return Buffer.from(await res.arrayBuffer());
        errors.push(`${tag}@${new URL(base).host}: HTTP ${res.status}`);
      } catch (error) {
        errors.push(`${tag}@${new URL(base).host}: ${error?.message || String(error)}`);
      }
    }
  }
  throw new Error(`mihomo release asset download failed [${errors.slice(0, 3).join(" | ")}]`);
}

// Minimal ZIP reader for the upstream mihomo Windows release asset: locate
// the mihomo executable in the central directory, then inflate its local-header entry.
// Avoids depending on an external unzip/PowerShell binary at runtime.
function extractExeFromZip(zip) {
  // Upstream mihomo-windows-amd64-vX.zip stores "mihomo-windows-amd64.exe";
  // some builds/packages use "mihomo.exe". Accept either.
  const isExeEntry = (entryName) => /(?:^|\/)mihomo(?:-windows-(?:amd64|386))?\.exe$/i.test(entryName);
  // End of central directory record (EOCD, 0x06054b50).
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("mihomo zip: EOCD not found");
  const entries = zip.readUInt16LE(eocd + 10);
  let cd = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < entries; i++) {
    if (zip.readUInt32LE(cd) !== 0x02014b50) throw new Error("mihomo zip: invalid central directory");
    const method = zip.readUInt16LE(cd + 10);
    const compSize = zip.readUInt32LE(cd + 20);
    const nameLen = zip.readUInt16LE(cd + 28);
    const extraLen = zip.readUInt16LE(cd + 30);
    const commentLen = zip.readUInt16LE(cd + 32);
    const localOffset = zip.readUInt32LE(cd + 42);
    const entryName = zip.subarray(cd + 46, cd + 46 + nameLen).toString("utf8");
    if (isExeEntry(entryName)) {
      const localNameLen = zip.readUInt16LE(localOffset + 26);
      const localExtraLen = zip.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const compressed = zip.subarray(dataStart, dataStart + compSize);
      const out = method === 0 ? compressed : inflateRawSync(compressed);
      if (out.length < 1_000_000) throw new Error("mihomo zip: extracted exe too small");
      return out;
    }
    cd += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error("mihomo zip: mihomo executable not found");
}

async function ensureBinary() {
  if (fs.existsSync(BIN_PATH)) return BIN_PATH;
  await fs.promises.mkdir(BIN_DIR, { recursive: true });
  // Exe-bundled / operator-provided binary: stage it before any network fetch so
  // Windows exe installs never depend on a runtime GitHub download.
  const stagedBin = (process.env.NINEROUTER_MIHOMO_BIN || '').trim();
  if (stagedBin && fs.existsSync(stagedBin)) {
    try {
      const tmp = BIN_PATH + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
      await fs.promises.copyFile(stagedBin, tmp);
      await fs.promises.rename(tmp, BIN_PATH);
      return BIN_PATH;
    } catch { /* fall through to other sources */ }
  }
  // Repair a legacy no-extension Windows binary left by an earlier download.
  if (LEGACY_BIN_PATH && fs.existsSync(LEGACY_BIN_PATH)) {
    try {
      fs.renameSync(LEGACY_BIN_PATH, BIN_PATH);
      return BIN_PATH;
    } catch { /* fall through to release asset download */ }
  }
  // Optional local release-asset stage (e.g. manually placed next to the app).
  const staged = path.resolve(process.cwd(), "assets", "bin", RELEASE_ASSET_NAME);
  if (RUNTIME_PLATFORM === "win32" && fs.existsSync(staged)) {
    try {
      fs.copyFileSync(staged, BIN_PATH);
      return BIN_PATH;
    } catch { /* fall through to release asset download */ }
  }
  if (RUNTIME_PLATFORM === "win32") {
    // Primary: our own GitHub release asset (mirrors-first, no zip extraction).
    try {
      const buf = await fetchReleaseAsset(RELEASE_ASSET_NAME);
      await fs.promises.writeFile(BIN_PATH, buf);
      return BIN_PATH;
    } catch (releaseError) {
      // Fallback: upstream mihomo Windows zip (the .gz URL does not exist).
      // Try mirrors first — github.com release downloads are often blocked or
      // time out on some networks — then read the exe straight out of the ZIP
      // with a minimal local-header reader (no external unzip binary needed).
      console.warn(`[clashCore] release asset download failed (${releaseError?.message || releaseError}), falling back to upstream mihomo zip`);
      const upstreamAsset = await upstreamAssetPath();
      const { res: zipRes } = await downloadUpstreamAsset(upstreamAsset);
      const out = extractExeFromZip(Buffer.from(await zipRes.arrayBuffer()));
      await fs.promises.writeFile(BIN_PATH, out);
      return BIN_PATH;
    }
  }
  // Non-Windows: upstream mihomo release .gz (mirrors-first, proxy/env/direct fallbacks).
  const { res } = await downloadUpstreamAsset(path.basename(assetUrl()));
  const out = gunzipSync(Buffer.from(await res.arrayBuffer()));
  await fs.promises.writeFile(BIN_PATH, out);
  fs.chmodSync(BIN_PATH, 0o755);
  return BIN_PATH;
}

function controllerPort() {
  return coreState?.controllerPort || DEFAULT_CONTROLLER_PORT;
}

// Reserve N distinct loopback ports simultaneously. Calling getFreePort() twice
// sequentially can hand back the same ephemeral port (OS reuse after close), which
// makes mihomo fail to bind mixed-port and external-controller on the same port.
function getFreePorts(count) {
  return new Promise((resolve, reject) => {
    const servers = Array.from({ length: count }, () => net.createServer());
    let settled = false;
    const finish = (err, ports) => {
      if (settled) return;
      settled = true;
      Promise.all(servers.map((s) => (s.listening ? new Promise((r) => s.close(r)) : Promise.resolve())))
        .then(() => (err ? reject(err) : resolve(ports)), reject);
    };
    for (const srv of servers) {
      srv.on("error", (err) => finish(err));
      srv.listen(0, "127.0.0.1", () => {
        if (servers.every((s) => s.listening)) finish(null, servers.map((s) => s.address().port));
      });
    }
  });
}

// subscriptions can be { name: url } (legacy) or { name: { url, file } };
// file provider paths are relative to the mihomo -d directory (<DATA_DIR>/clash).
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
    for (const [rawName, spec] of entries) {
      const name = sanitizeName(rawName);
      // proxy-providers is a MAP (name -> provider). The list form makes
      // mihomo 1.19.35 die with "cannot unmarshal !!seq into
      // map[string]map[string]interface {}" before the controller binds.
      const isFile = typeof spec === "object" && spec !== null && Boolean(spec.file);
      const url = typeof spec === "string" ? spec : spec?.url;
      lines.push(`  ${name}:`);
      lines.push(`    type: ${isFile ? "file" : "http"}`);
      if (isFile) lines.push(`    path: ./providers/${name}.yaml`);
      else {
        lines.push(`    url: ${url}`);
        lines.push(`    interval: ${PROVIDER_REFRESH_MS / 60000}`);
        lines.push(`    path: ./providers/${name}.yaml`);
      }
      lines.push(`    health-check:`);
      lines.push(`      enable: true`);
      lines.push(`      url: http://www.gstatic.com/generate_204`);
      lines.push(`      interval: ${PROVIDER_REFRESH_MS / 60000}`);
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
  if (child?.__spawnError) throw new Error(`mihomo spawn failed: ${child.__spawnError.message}`);
  try {
    while (Date.now() < deadline) {
      if (child?.__spawnError) throw new Error(`mihomo spawn failed: ${child.__spawnError.message}`);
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
    if (RUNTIME_PLATFORM === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
      return /mihomo/i.test(out);
    }
    return /mihomo/.test(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"));
  } catch {
    return false;
  }
}

async function killStaleCore() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
    if (Number.isFinite(pid) && pid > 0 && isOurCore(pid)) {
      if (RUNTIME_PLATFORM === "win32") {
        spawn("taskkill", ["/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
      } else {
        process.kill(pid, "SIGKILL");
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  } catch { /* no pid file / not running */ }
  try { fs.rmSync(PID_FILE, { force: true }); } catch { /* ignore */ }
}

async function startCore(subscriptions) {
  const bin = await ensureBinary();
  killStaleCore();
  const [mixedPort, controllerPortValue] = await getFreePorts(2);
  coreState = { mixedPort, controllerPort: controllerPortValue };
  await fs.promises.mkdir(PROVIDER_DIR, { recursive: true });
  const configPath = path.join(BIN_DIR, "config.yaml");
  await fs.promises.writeFile(configPath, buildClashConfig({ subscriptions, secret: CONTROLLER_SECRET, mixedPort, controllerPort: controllerPortValue }));
  // File-backed stdio (not a pipe): a pipe owned by this process dies with it,
  // taking the core down; the log file keeps the core alive across restarts.
  const logFd = fs.openSync(path.join(BIN_DIR, "core.log"), "a");
  // -d is required: mihomo resolves file provider paths relative to the config
  // directory, and refuses paths outside home/SAFE_PATHS. <DATA_DIR>/clash is
  // our persistent config directory.
  const child = spawn(bin, ["-d", BIN_DIR, "-f", configPath], { cwd: BIN_DIR, stdio: ["ignore", logFd, logFd], detached: RUNTIME_PLATFORM !== "win32" });
  fs.closeSync(logFd);
  child.on("error", (err) => { child.__spawnError = err; });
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
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`controller ${init.method || "GET"} ${path} failed: ${res.status}${detail ? ` (${detail.slice(0, 200)})` : ""}`);
  }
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

// Node names belonging to one subscription provider. The POOL group merges
// every provider, so the shared delay probe cannot tell which pool owns a node.
export async function fetchClashProviderNodeNames(providerName) {
  const safe = sanitizeName(providerName);
  const data = await controllerFetch(`/providers/proxies/${encodeURIComponent(safe)}`).catch(() => null);
  const names = (Array.isArray(data?.proxies) ? data.proxies : [])
    .map((entry) => entry?.name)
    .filter(Boolean);
  if (names.length) return names;
  try {
    const text = await fs.promises.readFile(providerFilePath(safe), "utf8");
    return text.split(/\r?\n/)
      .map((line) => /^-\s+name:\s*(.+?)\s*$/.exec(line)?.[1]?.replace(/^["']|["']$/g, "").trim())
      .filter(Boolean);
  } catch { return []; }
}

// Scope the shared latency-tested node list to each pool's own subscription.
// A pool whose provider cannot be attributed keeps the merged list (no egress loss).
export async function splitClashNodesByPool(nodes, poolIds) {
  const byPool = {};
  for (const poolId of poolIds) {
    const names = await fetchClashProviderNodeNames(poolId);
    if (!names.length) { byPool[poolId] = nodes; continue; }
    const owned = new Set(names);
    byPool[poolId] = nodes.filter((n) => owned.has(n.name));
  }
  return byPool;
}

// Iterate alive nodes in latency order; advance() switches the group selector
// to the next selectable node. Returns false when the list is exhausted.
// selectFn is injectable so the ordering logic is testable without a core.
export function createClashNodeAdvance(nodes, selectFn = selectClashProxy, startAt = null) {
  const alive = (nodes || [])
    .filter((n) => n && n.alive === true)
    .sort((a, b) => (a.delay ?? Infinity) - (b.delay ?? Infinity));
  const startIdx = startAt ? alive.findIndex((n) => n.name === startAt) : -1;
  let idx = startIdx >= 0 ? startIdx : -1;
  return {
    nodeOrder: alive.map((n) => n.name),
    currentKey: () => alive[idx]?.name || null,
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
export function getClashEgressConfig(pool, startAt = null) {
  const nodes = (pool && pool.nodes) || [];
  // Node order (latency sorted, alive only). The request is assumed to already
  // leave through the first address (egressSelect pins it before every
  // attempt), so the first advance() must move past it — not re-select it.
  const order = createClashNodeAdvance(nodes).nodeOrder;
  const start = startAt || order[0] || null;
  const advance = createClashNodeAdvance(nodes, selectClashProxy, start);
  // No alive node -> no egress: mihomo would fall back to its COMPATIBLE entry
  // and dial the target directly, leaking the real IP past a strict pool.
  const usable = order.length > 0;
  let current = advance.currentKey() || start;
  return {
    tunnelUrl: coreState && usable ? `http://127.0.0.1:${coreState.mixedPort}` : null,
    nodeOrder: order,
    currentKey: () => current,
    advance: async () => {
      const ok = await advance.advance();
      if (ok) current = advance.currentKey();
      return ok;
    },
    // Pin the node this attempt will use (mihomo keeps its own selector).
    initialAdvance: async () => {
      if (!current) return false;
      try { await selectClashProxy(current); return true; } catch { return false; }
    },
  };
}
