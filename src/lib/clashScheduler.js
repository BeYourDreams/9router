// Background maintenance for Clash subscription pools:
// - configurable interval (hours): re-fetch each subscription URL and stamp lastSyncedAt;
// - configurable interval (hours): delay-test every node in the shared group and persist
//   the latency-sorted node list that egress failover walks, with latency < proxyMaxLatencyMs.
import { getProxyPools, updateProxyPool, getSettings } from "@/models";
import { ensureClashCore, fetchClashNodeList, fetchWithProxyFallback } from "@/lib/network/clashCore";

const DEFAULT_REFRESH_HOURS = 1;
const DEFAULT_TEST_HOURS = 0.5;
const DEFAULT_MAX_LATENCY_MS = 3000;
const REQUEST_TIMEOUT_MS = 20000;
const SUBSCRIPTION_TYPES = new Set(["clash", "subscription"]);

// globalThis: a refresh/test triggered by boot, timer, manual test and create
// must never overlap into multiple core restarts or node-delay probes.
const g = (globalThis.__9rClashScheduler ??= { refreshRunning: false, testRunning: false });

export function isClashSubscriptionPool(pool) {
  return SUBSCRIPTION_TYPES.has(pool?.type);
}

function hoursToMs(hours, fallbackHours) {
  const n = Number(hours);
  if (!Number.isFinite(n) || n <= 0) return fallbackHours * 60 * 60 * 1000;
  return Math.max(60_000, n * 60 * 60 * 1000);
}

function maxLatencyMs(settings) {
  const n = Number(settings?.proxyMaxLatencyMs);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_LATENCY_MS;
}

async function activeClashPools() {
  const pools = await getProxyPools({ isActive: true });
  return pools.filter(isClashSubscriptionPool);
}

function subscriptionsOf(pools) {
  const subscriptions = {};
  for (const pool of pools) {
    if (pool.proxyUrl) subscriptions[pool.id] = pool.proxyUrl;
  }
  return subscriptions;
}

export async function refreshClashSubscriptions() {
  if (g.refreshRunning) return;
  g.refreshRunning = true;
  try {
  const pools = await activeClashPools();
  if (pools.length === 0) return;
  try {
    await ensureClashCore(subscriptionsOf(pools));
  } catch (error) {
    // No core (e.g. the mihomo download is unreachable): keep the pools and
    // surface the reason instead of dropping the whole tick.
    const message = error?.message || String(error);
    for (const pool of pools) await updateProxyPool(pool.id, { lastSyncError: message });
    return;
  }
  const now = new Date().toISOString();
  for (const pool of pools) {
    try {
      const res = await fetchWithProxyFallback(pool.proxyUrl, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await updateProxyPool(pool.id, { lastSyncedAt: now, lastSyncError: null });
    } catch (error) {
      await updateProxyPool(pool.id, { lastSyncError: error?.message || String(error) });
    }
  }
  } finally {
    g.refreshRunning = false;
  }
}

export async function testClashNodes() {
  if (g.testRunning) return;
  g.testRunning = true;
  try {
  const pools = await activeClashPools();
  if (pools.length === 0) return;
  const settings = await getSettings();
  const maxMs = maxLatencyMs(settings);
  let nodes;
  try {
    await ensureClashCore(subscriptionsOf(pools));
    nodes = await fetchClashNodeList();
  } catch (error) {
    const message = error?.message || String(error);
    // A test failure is not a dead pool: keep isActive untouched.
    for (const pool of pools) {
      await updateProxyPool(pool.id, {
        testStatus: "error",
        lastError: message,
        lastTestedAt: new Date().toISOString(),
      });
    }
    return;
  }
  // Only keep nodes whose measured latency meets the configured ceiling.
  nodes = nodes.map((n) =>
    n.alive && Number.isFinite(n.delay) && n.delay < maxMs
      ? n
      : { ...n, alive: false, delay: null }
  );
  const alive = nodes.filter((n) => n.alive).length;
  const now = new Date().toISOString();
  for (const pool of pools) {
    await updateProxyPool(pool.id, {
      nodes,
      lastTestedAt: now,
      testStatus: alive > 0 ? "active" : "error",
      lastError: alive > 0 ? null : "No reachable Clash node",
    });
  }
  } finally {
    g.testRunning = false;
  }
}

// Re-arm timers when settings change (hours-based intervals, hot reloadable).
export async function configureClashSchedulers(settings = null) {
  const cfg = settings || await getSettings();
  if (globalThis.__clashSchedulers) {
    clearInterval(globalThis.__clashSchedulers.refresh);
    clearInterval(globalThis.__clashSchedulers.test);
  }
  const refresh = setInterval(
    () => { refreshClashSubscriptions().catch(() => {}); },
    hoursToMs(cfg.clashRefreshIntervalHours, DEFAULT_REFRESH_HOURS)
  );
  const test = setInterval(
    () => { testClashNodes().catch(() => {}); },
    hoursToMs(cfg.clashTestIntervalHours, DEFAULT_TEST_HOURS)
  );
  refresh.unref?.();
  test.unref?.();
  globalThis.__clashSchedulers = { refresh, test };
  return globalThis.__clashSchedulers;
}

export function startClashSchedulers() {
  // Sync shortly after boot instead of waiting a full interval.
  const kickoff = setTimeout(() => {
    refreshClashSubscriptions().catch(() => {});
    testClashNodes().catch(() => {});
  }, 10_000);
  kickoff.unref?.();
  return configureClashSchedulers();
}
