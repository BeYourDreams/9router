// Background maintenance for Clash subscription pools:
// - every hour: re-fetch each subscription URL (the core refreshes its
//   proxy-providers on the same interval) and stamp lastSyncedAt;
// - every 30 minutes: delay-test every node in the shared group and persist
//   the latency-sorted node list that egress failover walks.
import { getProxyPools, updateProxyPool } from "@/models";
import { ensureClashCore, fetchClashNodeList, fetchWithProxyFallback } from "@/lib/network/clashCore";

const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const TEST_INTERVAL_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20000;

async function activeClashPools() {
  const pools = await getProxyPools({ isActive: true });
  return pools.filter((pool) => pool.type === "clash");
}

function subscriptionsOf(pools) {
  const subscriptions = {};
  for (const pool of pools) {
    if (pool.proxyUrl) subscriptions[pool.id] = pool.proxyUrl;
  }
  return subscriptions;
}

export async function refreshClashSubscriptions() {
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
}

export async function testClashNodes() {
  const pools = await activeClashPools();
  if (pools.length === 0) return;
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
}

export function startClashSchedulers() {
  if (globalThis.__clashSchedulers) return;
  const refresh = setInterval(() => { refreshClashSubscriptions().catch(() => {}); }, REFRESH_INTERVAL_MS);
  const test = setInterval(() => { testClashNodes().catch(() => {}); }, TEST_INTERVAL_MS);
  refresh.unref?.();
  test.unref?.();
  globalThis.__clashSchedulers = { refresh, test };
  // Sync shortly after boot instead of waiting a full interval.
  const kickoff = setTimeout(() => {
    refreshClashSubscriptions().catch(() => {});
    testClashNodes().catch(() => {});
  }, 10_000);
  kickoff.unref?.();
}
