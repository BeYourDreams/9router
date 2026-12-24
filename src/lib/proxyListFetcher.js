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

async function fetchAndParseList(url) {
  try {
    const { fetch } = await import("node:fetch");
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    console.error(`[ProxyListFetcher] Failed to fetch ${url}:`, error?.message || error);
    return null;
  }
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
    const scheme = protocols.includes("https") || protocols.includes("HTTPS") ? "https" : "http";
    proxies.push({
      proxyUrl: `${scheme}://${ip}:${port}`,
      name: p.name || `proxy-${randomUUID().slice(0, 8)}`,
      noProxy: p.noProxy || "",
      type: "http",
    });
  }
  return proxies;
}

async function ensureProxyListUrlsInSettings() {
  const settings = await getSettings();
  if (!Array.isArray(settings[PROXY_LIST_URLS_KEY]) || settings[PROXY_LIST_URLS_KEY].length === 0) {
    await updateSettings({ [PROXY_LIST_URLS_KEY]: DEFAULT_PROXY_LIST_URLS });
    return DEFAULT_PROXY_LIST_URLS;
  }
  return settings[PROXY_LIST_URLS_KEY];
}

async function testProxyLatency(proxyUrl, maxMs) {
  const result = await testProxyUrl({ proxyUrl, timeoutMs: maxMs });
  return result.ok && Number.isFinite(result.elapsedMs) && result.elapsedMs < maxMs
    ? { ok: true, elapsedMs: result.elapsedMs }
    : { ok: false, elapsedMs: result.elapsedMs ?? null };
}

export async function refreshProxyList() {
  const settings = await getSettings();
  const urls = await ensureProxyListUrlsInSettings();
  const maxMs = maxLatencyMs(settings);

  let allProxies = [];
  for (const url of urls) {
    const jsonData = await fetchAndParseList(url);
    if (jsonData) allProxies = allProxies.concat(parseProxiesFromJson(jsonData));
  }
  if (allProxies.length === 0) return { created: 0, active: 0 };

  // Deduplicate by proxyUrl
  const seen = new Set();
  const uniqueProxies = allProxies.filter((p) => {
    if (seen.has(p.proxyUrl)) return false;
    seen.add(p.proxyUrl);
    return true;
  });

  const existingPools = await getProxyPools({});
  const byUrl = new Map(existingPools.map((p) => [p.proxyUrl, p]));
  const now = new Date().toISOString();
  let created = 0;

  // Bound concurrent probes so a large free list does not open thousands of sockets.
  const concurrency = 10;
  let active = 0;
  for (let i = 0; i < uniqueProxies.length; i += concurrency) {
    const batch = uniqueProxies.slice(i, i + concurrency);
    await Promise.all(batch.map(async (proxy) => {
      const { ok, elapsedMs } = await testProxyLatency(proxy.proxyUrl, maxMs);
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
  console.log(`[ProxyListFetcher] created=${created} active=${active} maxLatency=${maxMs}ms sources=${urls.length}`);
  return { created, active };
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
