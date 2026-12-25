
// Safely normalize any value into a trimmed string.
function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

// Sentinel for the direct (no-proxy) lane in round rotation.
export const DIRECT_POOL_ID = "__none__";

const lastSuccessPoolIds = new Map(); // providerId → pool id of last successful proxied request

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
    if (!pool?.id || !normalizeString(pool.proxyUrl)) continue;
    if (pool.type === "subscription" || pool.type === "json") continue; // config source, not a direct egress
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
  providerSpecificData = {}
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
        proxyUrl;

      poolStrictProxy = proxyPool?.strictProxy === true;

      if (isValidPool) {
        // Clash subscription pools egress through the managed mihomo core
        // tunnel; the node advance closure walks the latency-sorted,
        // alive-only node list on network failure. A subscription URL is not
        // itself a proxy, so a stopped core means no egress (never a direct
        // dial to the subscription host).
        if (proxyPool.type === "clash") {
          const { getClashEgressConfig } = await import("@/lib/network/clashCore");
          const egress = getClashEgressConfig(proxyPool);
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
