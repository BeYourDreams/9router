// Background fetcher for free proxy list JSON/TXT sources (proxyscrape / proxifly).
// - Configurable via settings.proxyListUrls, settings.proxyListRefreshIntervalHours,
//   settings.proxyMaxLatencyMs
// - Periodically downloads each URL, parses the proxy entries, and latency-tests
//   them. Discovered addresses are persisted in the standalone proxyListEntries
//   table with lastTestedAt/latencyMs/alive, NOT as proxyPools rows.
// - Egress resolution reads alive entries in latency order and walks them on
//   proxy failure, mirroring Clash subscription node failover.
import { getSettings, updateSettings, getProxyListEntries, getAliveProxyListEntries, replaceProxyListEntries } from "@/lib/localDb.js";
import { testProxyUrl } from "@/lib/network/proxyTest.js";

const DEFAULT_REFRESH_HOURS = 0.5;
const DEFAULT_MAX_LATENCY_MS = 3000;
const PROBE_CONCURRENCY = 40;
const SOURCE_FETCH_CONCURRENCY = 8;
const PROXY_LIST_URLS_KEY = "proxyListUrls";
const REFRESH_HOURS_KEY = "proxyListRefreshIntervalHours";

// globalThis: instrumentation and API routes can load this module under different
// specifiers; a shared guard prevents overlapping refresh passes and lets a
// foreground request wait for (or trigger) an already-running one without
// blocking on the full probe with stale entries.
const g = (globalThis.__9rProxyList ??= { running: false, pending: null, generation: 0, bootToken: null });
const BOOT_TOKEN = `${process.pid}:${Date.now()}`;
if (g.bootToken !== BOOT_TOKEN) {
  g.bootToken = BOOT_TOKEN;
  g.generation += 1;
}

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

/** Explicitly configured source URLs; an empty list means "no sources", never defaults. */
async function getProxyListUrls() {
  const settings = await getSettings();
  return Array.isArray(settings[PROXY_LIST_URLS_KEY]) ? settings[PROXY_LIST_URLS_KEY] : [];
}

/** Bound a pool of async workers without waiting for slower trailing batches. */
async function mapConcurrent(items, concurrency, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: count }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await worker(items[i], i);
    }
  }));
  return out;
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

// Atomic add/remove so concurrent UI actions cannot lose a source URL.
// A refresh started while these run uses the generation counter to discard
// results computed from the old URL list.
export async function addProxyListUrl(url) {
  const normalized = String(url || "").trim();
  if (!normalized) return { added: false };
  let added = false;
  const urls = await updateSettings((current) => {
    const prev = Array.isArray(current[PROXY_LIST_URLS_KEY]) ? current[PROXY_LIST_URLS_KEY] : [];
    if (prev.includes(normalized)) return { [PROXY_LIST_URLS_KEY]: prev };
    added = true;
    return { [PROXY_LIST_URLS_KEY]: [...prev, normalized] };
  });
  return { added, urls: urls[PROXY_LIST_URLS_KEY] };
}

export async function removeProxyListUrl(url) {
  const normalized = String(url || "").trim();
  let removed = false;
  const urls = await updateSettings((current) => {
    const prev = Array.isArray(current[PROXY_LIST_URLS_KEY]) ? current[PROXY_LIST_URLS_KEY] : [];
    const next = prev.filter((u) => u !== normalized);
    removed = next.length !== prev.length;
    return { [PROXY_LIST_URLS_KEY]: next };
  });
  return { removed, urls: urls[PROXY_LIST_URLS_KEY] };
}

/** True while a background refresh is probing sources. Used by GET to avoid stale snapshots. */
export function isProxyListRefreshing() {
  return g.running || Boolean(g.pending);
}

/**
 * Start a refresh in the background and return immediately.
 * Callers pass `wait` when they need the finished probe results (explicit test/refresh);
 * addUrl/removeUrl/scheduler use wait=false so the UI never blocks on a slow source.
 * Concurrent calls coalesce onto the same in-flight pass; a mutation increments
 * the generation so a superseded pass never overwrites newer results.
 */
export function triggerProxyListRefresh({ wait = false, generation = null } = {}) {
  if (generation !== null && g.generation !== generation) return Promise.resolve({ skipped: true });
  if (g.pending) return wait ? g.pending : Promise.resolve({ pending: true });
  const startGeneration = g.generation;
  // Wait for the currently running pass to exit before starting a new one;
  // sqlite adapters are single-connection, so overlapping passes would
  // contend on the same DB handle. `pending` alone signals refreshing to GET.
  g.pending = (async () => {
    while (g.running) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (g.generation !== startGeneration) return { skipped: true, created: 0, active: 0, probes: [], entries: await getProxyListEntries() };
    return await refreshProxyList({ generation: startGeneration });
  })().finally(() => {
    g.pending = null;
  });
  return wait ? g.pending : Promise.resolve({ pending: true });
}

export async function refreshProxyList({ generation = null } = {}) {
  if (generation !== null && g.generation !== generation) {
    return { skipped: true, created: 0, active: 0, probes: [], entries: await getProxyListEntries() };
  }
  if (g.running) return { skipped: true, created: 0, active: 0, probes: [], entries: await getProxyListEntries() };
  g.running = true;
  const startGeneration = g.generation;
  try {
    const settings = await getSettings();
    const urls = await getProxyListUrls();
    const maxMs = maxLatencyMs(settings);
    const isCurrent = () => g.generation === startGeneration;

    // Fetch all sources in parallel; one slow/broken URL no longer serializes the rest.
    const fetched = await mapConcurrent(urls, SOURCE_FETCH_CONCURRENCY, async (url) => {
      try {
        const list = await fetchAndParseProxies(url);
        return list?.length ? list.map((p) => ({ ...p, sourceUrl: url })) : [];
      } catch (error) {
        console.error(`[ProxyListFetcher] Failed to fetch ${url}:`, error?.message || error);
        return [];
      }
    });
    if (!isCurrent()) return { skipped: true, created: 0, active: 0, probes: [], entries: await getProxyListEntries() };
    const allProxies = fetched.flat();
    if (allProxies.length === 0) {
      const entries = await replaceProxyListEntries([]);
      return { created: 0, active: 0, probes: [], entries };
    }

    // Deduplicate by proxyUrl, then probe everything concurrently (no artificial cap).
    const seen = new Set();
    const targets = allProxies.filter((p) => {
      if (seen.has(p.proxyUrl)) return false;
      seen.add(p.proxyUrl);
      return true;
    });
    const testedAt = new Date().toISOString();
    const probes = await mapConcurrent(targets, PROBE_CONCURRENCY, async (proxy) => {
      const { ok, elapsedMs } = await testProxyLatency(proxy.proxyUrl, maxMs);
      return {
        proxyUrl: proxy.proxyUrl,
        name: proxy.name,
        sourceUrl: proxy.sourceUrl,
        latencyMs: elapsedMs,
        alive: ok,
        lastTestedAt: testedAt,
      };
    });
    // Never persist results from a configuration that has since changed.
    if (!isCurrent()) return { skipped: true, created: 0, active: 0, probes: [], entries: await getProxyListEntries() };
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
    () => { triggerProxyListRefresh({ generation: g.generation }).catch(() => {}); },
    hoursToMs(cfg[REFRESH_HOURS_KEY], DEFAULT_REFRESH_HOURS)
  );
  interval.unref?.();
  globalThis.__proxyListScheduler = interval;
  return interval;
}

export async function startProxyListScheduler() {
  await getProxyListUrls();
  await configureProxyListScheduler();
  // Kick off in the background; never block boot on external fetches.
  setTimeout(() => { triggerProxyListRefresh().catch(() => {}); }, 10_000).unref?.();
}

/** Invalidate any in-flight refresh started before a source list / config mutation. */
export function invalidateProxyListRefresh() {
  g.generation += 1;
  return g.generation;
}
