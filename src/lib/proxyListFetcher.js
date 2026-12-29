// Background fetcher for free proxy list JSON/TXT sources (proxyscrape / proxifly).
// - Configurable via settings.proxyListUrls, settings.proxyListRefreshIntervalHours,
//   settings.proxyListProbeLimit and settings.proxyMaxLatencyMs
// - Periodically downloads each URL, parses the proxy entries, and latency-tests
//   them. Discovered addresses are persisted in the standalone proxyListEntries
//   table with lastTestedAt/latencyMs/alive, NOT as proxyPools rows.
// - Egress resolution reads alive entries in latency order and walks them on
//   proxy failure, mirroring Clash subscription node failover.
import { getSettings, updateSettings, getProxyListEntries, getAliveProxyListEntries, replaceProxyListEntries } from "@/lib/localDb.js";
import { testProxyUrl } from "@/lib/network/proxyTest.js";

const DEFAULT_REFRESH_HOURS = 0.5;
const DEFAULT_MAX_LATENCY_MS = 3000;
const DEFAULT_PROBE_LIMIT = 100;
const PROBE_CONCURRENCY = 10;
const PROXY_LIST_URLS_KEY = "proxyListUrls";
const REFRESH_HOURS_KEY = "proxyListRefreshIntervalHours";
const PROBE_LIMIT_KEY = "proxyListProbeLimit";

// globalThis: instrumentation and API routes can load this module under different
// specifiers; a shared guard prevents overlapping refresh passes.
const g = (globalThis.__9rProxyList ??= { running: false });

// The two free proxy list JSON sources requested by the user
export const DEFAULT_PROXY_LIST_URLS = [
  "https://cdn.jsdelivr.net/gh/proxyscrape/free-proxy-list@main/proxies/all/data.json",
  "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.json",
];

function hoursToMs(hours, fallbackHours) {
  const n = Number(hours);
  if (!Number.isFinite(n) || n <= 0) return fallbackHours * 60 * 60 * 1000;
  return Math.max(60_000, n * 60 * 60 * 1000);
}

function maxLatencyMs(settings) {
  const n = Number(settings?.proxyMaxLatencyMs);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_LATENCY_MS;
}

function probeLimit(settings) {
  const n = Number(settings?.[PROBE_LIMIT_KEY]);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 500) : DEFAULT_PROBE_LIMIT;
}

export function parseProxiesFromJson(jsonData) {
  if (!jsonData || typeof jsonData !== "object") return [];
  const proxies = [];
  const items = Array.isArray(jsonData) ? jsonData : Array.isArray(jsonData.proxies) ? jsonData.proxies : [];

  for (const p of items) {
    const ip = p?.ip || p?.ipv4 || p?.address;
    const port = p?.port;
    if (!ip || !port) continue;
    const protocols = Array.isArray(p.protocols) ? p.protocols : [];
    const declared = String(p.protocol || p.type || "").toLowerCase();
    const isSocks = protocols.some((x) => /^socks/i.test(String(x))) || /^socks/i.test(declared);
    if (isSocks) continue;
    const isHttps = protocols.includes("https") || protocols.includes("HTTPS") || declared === "https";
    const scheme = isHttps ? "https" : "http";
    const proxyUrl = `${scheme}://${ip}:${port}`;
    proxies.push({
      proxyUrl,
      name: p.name || `list-${proxyUrl.replace(/^[a-z]+:\/\//i, "").replace(/[^a-zA-Z0-9_.-]/g, "_")}`,
      noProxy: "",
      type: "http",
    });
  }
  return proxies;
}

// JSON list or plain-text proxy subscription (JSON / TXT).
// Both are batch address sources; the UI shows their fetched pool address + latency.
export function parseProxyListText(text) {
  const raw = String(text || "").trim();
  if (!raw) return [];
  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const parsed = parseProxiesFromJson(JSON.parse(raw));
      if (parsed.length) return parsed;
    } catch { /* fall through */ }
  }
  const out = [];
  const seen = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || /^#/.test(s)) continue;
    let proxyUrl = "";
    let name = "";
    if (/^(?:http|https):\/\//i.test(s)) {
      try {
        const u = new URL(s);
        proxyUrl = u.href.endsWith("/") && u.pathname === "/" ? u.href.slice(0, -1) : u.href;
        name = u.host;
      } catch { continue; }
    } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(s) || /^\[[0-9a-f:]+\]:\d+$/i.test(s)) {
      proxyUrl = "http://" + s;
      name = s;
    } else if (/^[^\s:/]+:\d+:[^\s:]+:[^\s:]+$/.test(s)) {
      const [host, port, user, pass] = s.split(":");
      proxyUrl = `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
      name = host + ":" + port;
    } else {
      continue;
    }
    if (seen.has(proxyUrl)) continue;
    seen.add(proxyUrl);
    out.push({ proxyUrl, name, noProxy: "", type: "http" });
  }
  return out;
}

export async function fetchAndParseProxies(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseProxyListText(await response.text());
}

async function ensureProxyListUrlsInSettings() {
  const settings = await getSettings();
  if (!Array.isArray(settings[PROXY_LIST_URLS_KEY]) || settings[PROXY_LIST_URLS_KEY].length === 0) {
    await updateSettings({ [PROXY_LIST_URLS_KEY]: DEFAULT_PROXY_LIST_URLS });
    return DEFAULT_PROXY_LIST_URLS;
  }
  return settings[PROXY_LIST_URLS_KEY];
}

export async function testProxyLatency(proxyUrl, maxMs) {
  const result = await testProxyUrl({ proxyUrl, timeoutMs: maxMs });
  return result.ok && Number.isFinite(result.elapsedMs) && result.elapsedMs < maxMs
    ? { ok: true, elapsedMs: result.elapsedMs }
    : { ok: false, elapsedMs: result.elapsedMs ?? null };
}

/** Persisted discovered candidates (alive first, fastest first). */
export function getDiscoveredProxyCandidates() {
  return getProxyListEntries();
}

export async function getUsableProxyListCandidates(settings = null) {
  const cfg = settings || await getSettings();
  return getAliveProxyListEntries(maxLatencyMs(cfg));
}

// Add a source URL to settings and trigger a refresh.
export async function addProxyListUrl(url) {
  const normalized = String(url || "").trim();
  if (!normalized) return { added: false };
  const settings = await getSettings();
  const urls = Array.isArray(settings[PROXY_LIST_URLS_KEY]) ? settings[PROXY_LIST_URLS_KEY] : [];
  if (urls.includes(normalized)) return { added: false, urls };
  const next = [...urls, normalized];
  await updateSettings({ [PROXY_LIST_URLS_KEY]: next });
  return { added: true, urls: next };
}

export async function removeProxyListUrl(url) {
  const normalized = String(url || "").trim();
  const settings = await getSettings();
  const urls = Array.isArray(settings[PROXY_LIST_URLS_KEY]) ? settings[PROXY_LIST_URLS_KEY] : [];
  const next = urls.filter((u) => u !== normalized);
  if (next.length === urls.length) return { removed: false, urls };
  await updateSettings({ [PROXY_LIST_URLS_KEY]: next });
  return { removed: true, urls: next };
}

export async function refreshProxyList() {
  if (g.running) return { skipped: true, created: 0, active: 0, probes: [], entries: await getProxyListEntries() };
  g.running = true;
  try {
    const settings = await getSettings();
    const urls = await ensureProxyListUrlsInSettings();
    const maxMs = maxLatencyMs(settings);
    const limit = probeLimit(settings);

    let allProxies = [];
    for (const url of urls) {
      try {
        const list = await fetchAndParseProxies(url);
        if (list?.length) {
          allProxies = allProxies.concat(list.map((p) => ({ ...p, sourceUrl: url })));
        }
      } catch (error) {
        console.error(`[ProxyListFetcher] Failed to fetch ${url}:`, error?.message || error);
      }
    }
    if (allProxies.length === 0) {
      const entries = await replaceProxyListEntries([]);
      return { created: 0, active: 0, probes: [], entries };
    }

    // Deduplicate by proxyUrl
    const seen = new Set();
    const uniqueProxies = allProxies.filter((p) => {
      if (seen.has(p.proxyUrl)) return false;
      seen.add(p.proxyUrl);
      return true;
    });
    // Cap probes so a public free list with thousands of dead endpoints never
    // wedges the scheduler or the event loop.
    const targets = uniqueProxies.slice(0, limit);
    const testedAt = new Date().toISOString();
    const probes = [];
    for (let i = 0; i < targets.length; i += PROBE_CONCURRENCY) {
      const batch = targets.slice(i, i + PROBE_CONCURRENCY);
      const entries = await Promise.all(batch.map(async (proxy) => {
        const { ok, elapsedMs } = await testProxyLatency(proxy.proxyUrl, maxMs);
        return {
          proxyUrl: proxy.proxyUrl,
          name: proxy.name,
          sourceUrl: proxy.sourceUrl,
          latencyMs: elapsedMs,
          alive: ok,
          lastTestedAt: testedAt,
        };
      }));
      probes.push(...entries);
    }
    const entries = await replaceProxyListEntries(probes);
    const active = probes.filter((p) => p.alive).length;
    console.log(`[ProxyListFetcher] created=0 active=${active} probes=${probes.length} maxLatency=${maxMs}ms sources=${urls.length}`);
    return { created: 0, active, probes, entries };
  } finally {
    g.running = false;
  }
}

export async function configureProxyListScheduler(settings = null) {
  const cfg = settings || await getSettings();
  if (globalThis.__proxyListScheduler) clearInterval(globalThis.__proxyListScheduler);
  const interval = setInterval(
    () => { refreshProxyList().catch(() => {}); },
    hoursToMs(cfg[REFRESH_HOURS_KEY], DEFAULT_REFRESH_HOURS)
  );
  interval.unref?.();
  globalThis.__proxyListScheduler = interval;
  return interval;
}

export async function startProxyListScheduler() {
  await ensureProxyListUrlsInSettings();
  await configureProxyListScheduler();
  // Kick off in the background; never block boot on external fetches.
  setTimeout(() => { refreshProxyList().catch(() => {}); }, 10_000).unref?.();
}
