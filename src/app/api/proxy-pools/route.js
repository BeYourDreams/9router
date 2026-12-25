import { NextResponse } from "next/server";
import { createProxyPool, getProviderConnections, getProxyPools } from "@/models";

function toBoolean(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

// Root and item routes must agree: "subscription" is the legacy alias for a
// Clash YAML subscription pool, and "json" is a batch proxy-list URL.
const VALID_PROXY_TYPES = ["http", "vercel", "cloudflare", "deno", "netlify", "clash", "json", "subscription"];

// A batch proxy-list URL is a JSON list or plain-text subscription. Both are
// handled by the proxy-list fetcher and shown as address + latency in the UI.
function isBatchProxyListUrl(url) {
  const s = String(url || "").trim();
  return /\.(?:json|txt|yaml|yml)(?:\?|#|$)/i.test(s) || /free-proxy-list|proxylist|proxy-list/i.test(s);
}


function normalizeProxyPoolInput(body = {}) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const proxyUrl = typeof body?.proxyUrl === "string" ? body.proxyUrl.trim() : "";
  const noProxy = typeof body?.noProxy === "string" ? body.noProxy.trim() : "";
  const isActive = body?.isActive === undefined ? true : body.isActive === true;
  const strictProxy = body?.strictProxy === true;
  const rawType = VALID_PROXY_TYPES.includes(body?.type) ? body.type : "http";
  // One canonical subscription type across core, scheduler and tests.
  const type = rawType === "subscription" ? "clash" : rawType;

  if (!name) {
    return { error: "Name is required" };
  }

  if (!proxyUrl) {
    return { error: "Proxy URL is required" };
  }

  return { name, proxyUrl, noProxy, isActive, strictProxy, type };
}

function buildUsageMap(connections = []) {
  const usageMap = new Map();

  for (const connection of connections) {
    const proxyPoolId = connection?.providerSpecificData?.proxyPoolId;
    if (!proxyPoolId) continue;

    usageMap.set(proxyPoolId, (usageMap.get(proxyPoolId) || 0) + 1);
  }

  return usageMap;
}

// GET /api/proxy-pools - List proxy pools
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const isActive = toBoolean(searchParams.get("isActive"));
    const includeUsage = searchParams.get("includeUsage") === "true";

    const filter = {};
    if (isActive !== undefined) {
      filter.isActive = isActive;
    }

    const proxyPools = await getProxyPools(filter);

    if (!includeUsage) {
      return NextResponse.json({ proxyPools });
    }

    const connections = await getProviderConnections();
    const usageMap = buildUsageMap(connections);

    const enrichedProxyPools = proxyPools.map((pool) => ({
      ...pool,
      boundConnectionCount: usageMap.get(pool.id) || 0,
    }));

    return NextResponse.json({ proxyPools: enrichedProxyPools });
  } catch (error) {
    console.log("Error fetching proxy pools:", error);
    return NextResponse.json({ error: "Failed to fetch proxy pools" }, { status: 500 });
  }
}

// POST /api/proxy-pools - Create proxy pool
export async function POST(request) {
  try {
    const body = await request.json();
    const normalized = normalizeProxyPoolInput(body);

    if (normalized.error) {
      return NextResponse.json({ error: normalized.error }, { status: 400 });
    }

    const proxyPool = await createProxyPool(normalized);

    // Clash subscriptions need the managed core running: start it and run the
    // first sync/test cycle in the background (never block the create call).
    if (proxyPool.type === "clash") {
      import("@/lib/clashScheduler")
        .then(({ refreshClashSubscriptions, testClashNodes }) => {
          refreshClashSubscriptions().catch(() => {});
          testClashNodes().catch(() => {});
        })
        .catch(() => {});
    }
    // JSON subscription pools: add the URL to the fetcher list and refresh now.
    if (proxyPool.type === "json" || isBatchProxyListUrl(proxyPool.proxyUrl)) {
      import("@/lib/proxyListFetcher")
        .then(async ({ refreshProxyList }) => {
          const { getSettings, updateSettings } = await import("@/lib/localDb");
          const settings = await getSettings();
          const urls = Array.isArray(settings.proxyListUrls) ? settings.proxyListUrls : [];
          if (!urls.includes(proxyPool.proxyUrl)) {
            await updateSettings({ proxyListUrls: [...urls, proxyPool.proxyUrl] });
          }
          await refreshProxyList().catch(() => {});
        })
        .catch(() => {});
    }

    return NextResponse.json({ proxyPool }, { status: 201 });
  } catch (error) {
    console.log("Error creating proxy pool:", error);
    return NextResponse.json({ error: "Failed to create proxy pool" }, { status: 500 });
  }
}
