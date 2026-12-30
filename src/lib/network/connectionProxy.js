
// Safely normalize any value into a trimmed string.
function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

// Sentinel for the direct (no-proxy) lane in round rotation.
export const DIRECT_POOL_ID = "__none__";
// Virtual pool id for the standalone proxy-list egress (persisted in proxyListEntries).
export const PROXY_LIST_POOL_ID = "__proxy_list__";

const lastSuccessPoolIds = new Map(); // providerId → pool id of last successful proxied request

// Walk persisted proxy-list entries in latency order, starting with the fastest
// alive address. Returns the ordered list of usable proxy URLs.
export function createProxyListEgressConfig(entries, startAt = null) {
  const alive = (entries || [])
    .filter((e) => e && e.alive === true && Number.isFinite(e.latencyMs))
    .sort((a, b) => a.latencyMs - b.latencyMs);
  const startIdx = startAt ? alive.findIndex((e) => e.proxyUrl === startAt) : -1;
  let idx = startIdx >= 0 ? startIdx + 1 : 1; // idx is 1-based: tunnelUrl = alive[idx - 1]
  return {
    tunnelUrl: alive[idx - 1]?.proxyUrl || null,
    nodeOrder: alive.map((e) => e.proxyUrl),
    currentKey: () => alive[idx - 1]?.proxyUrl || null,
    advance: async () => {
      if (idx >= alive.length) return false;
      idx += 1;
      return true;
    },
  };
}

/** Remember the pool that served a successful proxied request (direct is ignored). */
export function rememberProxyPoolSuccess(providerId, poolId) {
  if (providerId && poolId && poolId !== DIRECT_POOL_ID) lastSuccessPoolIds.set(providerId, poolId);
}

/**
 * Pool ids that can actually carry traffic right now: a clash pool needs its
 * managed core tunnel, and a stopped core must never be selected (the egress
 * would be empty and the request would refuse or leak direct).
 */
export async function filterUsableProxyPoolIds(pools) {
  let maxMs = 3000;
  try {
    const { getSettings } = await import("@/lib/localDb");
    const s = await getSettings();
    const n = Number(s?.proxyMaxLatencyMs);
    if (Number.isFinite(n) && n > 0) maxMs = n;
  } catch {}
  const out = [];
  for (const pool of pools || []) {
    if (!pool?.id || (pool.id !== PROXY_LIST_POOL_ID && !normalizeString(pool.proxyUrl))) continue;
    if (pool.type === "subscription" || pool.type === "json") continue; // config source, not a direct egress
    if (pool.id === PROXY_LIST_POOL_ID) {
      const { getAliveProxyListEntries } = await import("@/lib/localDb");
      const entries = await getAliveProxyListEntries(maxMs);
      if (entries.length > 0) out.push(pool.id);
      continue;
    }
    if (Number.isFinite(pool.latencyMs) && pool.latencyMs >= maxMs) continue;
    if (pool.type === "clash" || pool.type === "subscription") {
      const { getClashEgressConfig } = await import("@/lib/network/clashCore");
      if (!getClashEgressConfig(pool).tunnelUrl) continue;
    }
    out.push(pool.id);
  }
  return out;
}

/**
 * Pick the next egress, skipping exclusions.
 * round-robin: direct first, then last successful pool, then pools in order
 * random:      uniform random pool
 * none:        first pool
 */
export function pickProxyPoolId(poolIds, strategy, providerId, excludeProxyPoolIds = new Set()) {
  const pools = (poolIds || []).filter(id => id && !excludeProxyPoolIds.has(id));
  if (strategy === "round-robin") {
    if (!excludeProxyPoolIds.has(DIRECT_POOL_ID)) return DIRECT_POOL_ID;
    const last = lastSuccessPoolIds.get(providerId);
    return last && pools.includes(last) ? last : (pools[0] || null);
  }
  if (pools.length === 0) return null;
  if (strategy === "random") return pools[Math.floor(Math.random() * pools.length)];
  return pools[0];
}

/**
 * Normalize legacy proxy configuration.
 */
function normalizeLegacyProxy(providerSpecificData = {}) {
  const connectionProxyEnabled =
    providerSpecificData?.connectionProxyEnabled === true;

  const connectionProxyUrl = normalizeString(
    providerSpecificData?.connectionProxyUrl
  );

  const connectionNoProxy = normalizeString(
    providerSpecificData?.connectionNoProxy
  );

  return {
    connectionProxyEnabled,
    connectionProxyUrl,
    connectionNoProxy,
  };
}

export function proxyConfigFromPool(proxyPool) {
  if (!proxyPool || proxyPool.isActive !== true) return null;
  if (proxyPool.id === PROXY_LIST_POOL_ID) {
    return {
      source: "proxyList",
      proxyPoolId: proxyPool.id,
      proxyPool,
      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: "",
      strictProxy: proxyPool.strictProxy === true,
    };
  }
  // Clash pools egress through the core tunnel resolved in
  // resolveConnectionProxyConfig; their proxyUrl is a subscription, not a proxy.
  if (proxyPool.type === "clash" || proxyPool.type === "subscription") return null;
  // JSON pools are a subscription list source, not a usable proxy endpoint.
  if (proxyPool.type === "subscription" || proxyPool.type === "json") return null;

  const proxyUrl = normalizeString(proxyPool.proxyUrl);
  if (!proxyUrl) return null;

  const noProxy = normalizeString(proxyPool.noProxy);
  const isRelay = ["vercel", "cloudflare", "deno", "netlify"].includes(proxyPool.type);

  return {
    source: isRelay ? proxyPool.type : "pool",

    proxyPoolId: proxyPool.id || null,
    proxyPool,

    connectionProxyEnabled: !isRelay,
    connectionProxyUrl: isRelay ? "" : proxyUrl,
    connectionNoProxy: noProxy,

    strictProxy: proxyPool.strictProxy === true,

    vercelRelayUrl: isRelay ? proxyUrl : "",
  };
}

/**
 * Resolve final proxy configuration.
 *
 * Priority:
 * 1. Proxy Pool
 * 2. Legacy Proxy
 * 3. No Proxy
 */
export async function resolveConnectionProxyConfig(
  providerSpecificData = {}, egressCursor = null
) {
  try {
    const proxyPoolIdRaw = normalizeString(
      providerSpecificData?.proxyPoolId
    );

    // "__none__" means explicitly disabled
    const proxyPoolId =
      proxyPoolIdRaw === DIRECT_POOL_ID ? "" : proxyPoolIdRaw;

    const legacy = normalizeLegacyProxy(providerSpecificData);

    // A strict pool must keep its guarantee even when the pool itself is not
    // usable (inactive, or saved without a url). Otherwise the unusable-pool
    // path below reports strictProxy:false and the request silently leaves
    // over the direct IP — the leak strict mode exists to prevent (#4333).
    let poolStrictProxy = false;

    /**
     * -----------------------------
     * Proxy Pool Resolution
     * -----------------------------
     */
    if (proxyPoolId) {
      const { getProxyPoolById } = await import("@/models");
      const proxyPool = await getProxyPoolById(proxyPoolId);

      const proxyUrl = normalizeString(proxyPool?.proxyUrl);

      const isValidPool =
        proxyPool &&
        proxyPool.isActive === true &&
        (proxyUrl || proxyPool.id === PROXY_LIST_POOL_ID);

      poolStrictProxy = proxyPool?.strictProxy === true;

      if (isValidPool) {
        // Standalone proxy list: resolve the fastest alive persisted entry, with
        // a latency-ordered advance closure for failover (same contract as clash).
        if (proxyPool.id === PROXY_LIST_POOL_ID) {
          const { getAliveProxyListEntries, getSettings } = await import("@/lib/localDb");
          const cfg = await getSettings();
          const n = Number(cfg?.proxyMaxLatencyMs);
          const maxMs = Number.isFinite(n) && n > 0 ? n : 3000;
          const entries = await getAliveProxyListEntries(maxMs);
          const egress = createProxyListEgressConfig(entries, egressCursor);
          return {
            source: "pool",
            proxyPoolId: proxyPool.id,
            proxyPool,
            connectionProxyEnabled: egress.tunnelUrl ? true : false,
            connectionProxyUrl: egress.tunnelUrl || "",
            connectionNoProxy: normalizeString(proxyPool.noProxy),
            strictProxy: proxyPool.strictProxy === true || cfg.proxyListStrictProxy === true,
            proxyListFallbackUrls: egress.nodeOrder.slice(Math.max(0, egress.nodeOrder.indexOf(egress.currentKey()) + 1)),
            egressCursor: egress.currentKey(),
            egressNodeOrder: egress.nodeOrder,
            clashNodeAdvance: null,
            egressSelect: async () => {},
            advanceEgress: async () => {
              if (!(await egress.advance())) return null;
              return egress.currentKey();
            },
          };
        }
        // Clash subscription pools egress through the managed mihomo core
        // tunnel; the node advance closure walks the latency-sorted,
        // alive-only node list on network failure. A subscription URL is not
        // itself a proxy, so a stopped core means no egress (never a direct
        // dial to the subscription host).
        if (proxyPool.type === "clash") {
          const { getClashEgressConfig } = await import("@/lib/network/clashCore");
          const egress = getClashEgressConfig(proxyPool, egressCursor);
          if (egress.tunnelUrl) {
            return {
              source: "pool",
              proxyPoolId: proxyPool.id,
              proxyPool,
              connectionProxyEnabled: true,
              connectionProxyUrl: egress.tunnelUrl,
              connectionNoProxy: normalizeString(proxyPool.noProxy),
              strictProxy: proxyPool.strictProxy === true,
              clashNodeAdvance: egress.advance,
              egressCursor: egress.currentKey(),
              egressNodeOrder: egress.nodeOrder,
              egressSelect: egress.initialAdvance,
              advanceEgress: async () => {
                if (!(await egress.advance())) return null;
                return egress.currentKey();
              },
            };
          }
          // Core down or no alive node: no tunnel exists. strictProxy makes
          // proxyFetch refuse instead of dialing the real IP (the pool's
          // subscription URL is not a proxy).
          return {
            source: "pool",
            proxyPoolId: proxyPool.id,
            proxyPool,
            connectionProxyEnabled: true,
            connectionProxyUrl: "",
            connectionNoProxy: normalizeString(proxyPool.noProxy),
            strictProxy: true,
          };
        } else {
          return proxyConfigFromPool(proxyPool);
        }
      }
    }

    /**
     * -----------------------------
     * Legacy Proxy Fallback
     * -----------------------------
     */
    if (
      legacy.connectionProxyEnabled &&
      legacy.connectionProxyUrl
    ) {
      return {
        source: "legacy",

        proxyPoolId: proxyPoolId || null,
        proxyPool: null,

        strictProxy: poolStrictProxy,

        ...legacy,
      };
    }

    /**
     * -----------------------------
     * No Proxy Config
     * -----------------------------
     */
    return {
      source: "none",

      proxyPoolId: proxyPoolId || null,
      proxyPool: null,

      strictProxy: poolStrictProxy,

      ...legacy,
    };
  } catch (error) {
    console.error(
      "[resolveConnectionProxyConfig] Failed to resolve proxy config:",
      error
    );

    return {
      source: "error",

      proxyPoolId: null,
      proxyPool: null,

      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: "",

      strictProxy: false,
    };
  }
}
