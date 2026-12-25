// Background fetcher for free proxy list JSON sources (proxyscrape / proxifly).
// - Configurable via settings.proxyListUrls and settings.proxyListRefreshIntervalHours
// - Periodically downloads each URL, parses the proxy entries, creates proxy pools
//   with type "http", and latency-tests them (only < proxyMaxLatencyMs remain active).
import { getSettings, updateSettings } from "@/lib/localDb.js";
import { getProxyPools, createProxyPool, updateProxyPool } from "@/models";
import { randomUUID } from "node:crypto";
import { testProxyUrl } from "@/lib/network/proxyTest.js";

const DEFAULT_REFRESH_HOURS = 6;
const DEFAULT_MAX_LATENCY_MS = 3000;
const PROXY_LIST_URLS_KEY = "proxyListUrls";
const REFRESH_HOURS_KEY = "proxyListRefreshIntervalHours";
const PROBE_CONCURRENCY = 10;

// globalThis: instrumentation and API routes can load this module under different
// specifiers; a shared guard prevents overlapping refresh passes from piling up
// sockets/DB writes and stalling requests.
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
    proxies.push({
      proxyUrl: `${scheme}://${ip}:${port}`,
      name: p.name || `proxy-${randomUUID().slice(0, 8)}`,
      noProxy: p.noProxy || "",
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

export async function refreshProxyList() {
  if (g.running) return { skipped: true, created: 0, active: 0 };
  g.running = true;
  try {
  const settings = await getSettings();
  const urls = await ensureProxyListUrlsInSettings();
  const maxMs = maxLatencyMs(settings);

  let allProxies = [];
  for (const url of urls) {
    try {
      const list = await fetchAndParseProxies(url);
      if (list?.length) allProxies = allProxies.concat(list);
    } catch (error) {
      console.error(`[ProxyListFetcher] Failed to fetch ${url}:`, error?.message || error);
    }
  }
  if (allProxies.length === 0) return { created: 0, active: 0, proxies: [] };

  // Deduplicate by proxyUrl
  const seen = new Set();
  const uniqueProxies = allProxies.filter((p) => {
    if (seen.has(p.proxyUrl)) return false;
    seen.add(p.proxyUrl);
    return true;
  });
  const now = new Date().toISOString();
  const results = { created: 0, active: 0, proxies: [] };

  const existingPools = await getProxyPools({});
  const byUrl = new Map(existingPools.map((p) => [p.proxyUrl, p]));
  let created = 0;

  // Bound concurrent probes so a large free list does not open thousands of sockets.
  const concurrency = PROBE_CONCURRENCY;
  // Cap a scheduled pass to the first 100 unique addresses per source set: a
  // public free list can contain thousands of dead endpoints, which would hold
  // the scheduler busy for minutes on every run.
  const targets = uniqueProxies.slice(0, 100);
  let active = 0;
  for (let i = 0; i < targets.length; i += concurrency) {
    const batch = targets.slice(i, i + concurrency);
    await Promise.all(batch.map(async (proxy) => {
      const { ok, elapsedMs } = await testProxyLatency(proxy.proxyUrl, maxMs);
      results.proxies.push({ proxyUrl: proxy.proxyUrl, name: proxy.name, latencyMs: elapsedMs, ok });
      const existing = byUrl.get(proxy.proxyUrl);
      if (existing) {
        // Only active candidates within latency ceiling are kept usable.
        await updateProxyPool(existing.id, {
          testStatus: ok ? "active" : "error",
          lastTestedAt: now,
          lastError: ok ? null : `Latency ${elapsedMs ?? "timeout"}ms >= ${maxMs}ms or probe failed`,
          latencyMs: elapsedMs,
          isActive: ok,
        });
        if (ok) active++;
      } else if (ok) {
        const pool = await createProxyPool({
          name: proxy.name,
          proxyUrl: proxy.proxyUrl,
          noProxy: proxy.noProxy,
          type: "http",
          isActive: true,
          testStatus: "active",
          lastTestedAt: now,
          lastError: null,
          latencyMs: elapsedMs,
        });
        byUrl.set(proxy.proxyUrl, pool);
        created++;
        active++;
      }
    }));
  }
  results.created = created;
  results.active = active;
  console.log(`[ProxyListFetcher] created=${created} active=${active} maxLatency=${maxMs}ms sources=${urls.length}`);
  return results;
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
