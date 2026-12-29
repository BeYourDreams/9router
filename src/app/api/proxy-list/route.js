import { NextResponse } from "next/server";
import { getSettings, updateSettings, getProxyListEntries, getAliveProxyListEntries } from "@/lib/localDb";
import {
  addProxyListUrl,
  removeProxyListUrl,
  parseProxyListText,
  triggerProxyListRefresh,
  invalidateProxyListRefresh,
  isProxyListRefreshing,
} from "@/lib/proxyListFetcher";
import { PROXY_LIST_POOL_ID, createProxyListEgressConfig } from "@/lib/network/connectionProxy";

export const dynamic = "force-dynamic";

function toBoolean(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function maxLatencyMs(settings) {
  const n = Number(settings?.proxyMaxLatencyMs);
  return Number.isFinite(n) && n > 0 ? n : 3000;
}

/** GET /api/proxy-list — standalone proxy-list state, sources and latency-sorted entries. */
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const isActive = toBoolean(searchParams.get("isActive"));
    const settings = await getSettings();
    const maxMs = maxLatencyMs(settings);
    const entries = await getProxyListEntries();
    const alive = entries.filter((e) => e.alive && Number.isFinite(e.latencyMs) && e.latencyMs < maxMs);
    const egress = createProxyListEgressConfig(alive);
    const filtered = isActive === undefined ? entries : (isActive ? alive : entries.filter((e) => !e.alive));
    const enabled = settings.proxyListEnabled !== false && alive.length > 0;
    return NextResponse.json({
      id: PROXY_LIST_POOL_ID,
      isActive: enabled,
      configuredActive: settings.proxyListEnabled !== false,
      strictProxy: settings.proxyListStrictProxy === true,
      urls: Array.isArray(settings.proxyListUrls) ? settings.proxyListUrls : [],
      refreshing: isProxyListRefreshing(),
      refreshIntervalHours: settings.proxyListRefreshIntervalHours ?? 0.5,
      maxLatencyMs: maxMs,
      lastRefreshedAt: alive[0]?.lastTestedAt || null,
      aliveCount: alive.length,
      totalCount: entries.length,
      egressOrder: egress.nodeOrder,
      entries: filtered,
    });
  } catch (error) {
    console.error("Error fetching proxy list:", error);
    return NextResponse.json({ error: "Failed to fetch proxy list" }, { status: 500 });
  }
}

/** POST /api/proxy-list — add a source URL, refresh now, or clear entries. */
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const action = String(body?.action || "refresh");

    if (action === "addUrl") {
      const url = String(body?.url || "").trim();
      if (!url) return NextResponse.json({ error: "URL is required" }, { status: 400 });
      try { new URL(url); } catch { return NextResponse.json({ error: "Invalid URL" }, { status: 400 }); }
      // Quick connectivity/parse check before persisting; full probing then runs async.
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return NextResponse.json({ error: `HTTP ${res.status}` }, { status: 400 });
      if (parseProxyListText(await res.text()).length === 0) {
        return NextResponse.json({ error: "No proxies found at URL" }, { status: 400 });
      }
      await addProxyListUrl(url);
      const generation = invalidateProxyListRefresh();
      triggerProxyListRefresh({ generation }).catch(() => {});
    } else if (action === "removeUrl") {
      await removeProxyListUrl(body?.url);
      const generation = invalidateProxyListRefresh();
      // Removing the last source must clear entries immediately and never re-seed defaults.
      const settings = await getSettings();
      if (!Array.isArray(settings.proxyListUrls) || settings.proxyListUrls.length === 0) {
        const { clearProxyListEntries } = await import("@/lib/localDb");
        await clearProxyListEntries();
      } else {
        triggerProxyListRefresh({ generation }).catch(() => {});
      }
    } else if (action === "clear") {
      const { clearProxyListEntries } = await import("@/lib/localDb");
      await clearProxyListEntries();
    } else {
      await triggerProxyListRefresh({ wait: true });
    }

    return await GET(request);
  } catch (error) {
    console.error("Error updating proxy list:", error);
    return NextResponse.json({ error: "Failed to update proxy list" }, { status: 500 });
  }
}

/** PATCH /api/proxy-list — update list settings (sources, interval, ceiling, active). */
export async function PATCH(request) {
  try {
    const body = await request.json();
    const updates = {};
    if (Object.prototype.hasOwnProperty.call(body, "proxyListUrls")) {
      if (!Array.isArray(body.proxyListUrls) || body.proxyListUrls.some((u) => typeof u !== "string")) {
        return NextResponse.json({ error: "proxyListUrls must be an array of strings" }, { status: 400 });
      }
      updates.proxyListUrls = body.proxyListUrls.map((u) => u.trim()).filter(Boolean);
    }
    if (Object.prototype.hasOwnProperty.call(body, "proxyListRefreshIntervalHours")) {
      const n = Number(body.proxyListRefreshIntervalHours);
      if (!Number.isFinite(n) || n <= 0) return NextResponse.json({ error: "Invalid refresh interval" }, { status: 400 });
      updates.proxyListRefreshIntervalHours = n;
    }
    if (Object.prototype.hasOwnProperty.call(body, "proxyMaxLatencyMs")) {
      const n = Number(body.proxyMaxLatencyMs);
      if (!Number.isFinite(n) || n <= 0) return NextResponse.json({ error: "Invalid max latency" }, { status: 400 });
      updates.proxyMaxLatencyMs = n;
    }
    if (Object.prototype.hasOwnProperty.call(body, "isActive")) {
      updates.proxyListEnabled = body.isActive === true;
    }
    if (Object.prototype.hasOwnProperty.call(body, "strictProxy")) {
      updates.proxyListStrictProxy = body.strictProxy === true;
    }
    if (Object.keys(updates).length > 0) await updateSettings(updates);
    const generation = invalidateProxyListRefresh();
    if (updates.proxyListRefreshIntervalHours !== undefined || updates.proxyListUrls !== undefined) {
      const { configureProxyListScheduler } = await import("@/lib/proxyListFetcher");
      await configureProxyListScheduler(await getSettings());
    }
    if (updates.proxyListUrls) {
      const settings = await getSettings();
      if (!settings.proxyListUrls.length) {
        const { clearProxyListEntries } = await import("@/lib/localDb");
        await clearProxyListEntries();
      } else {
        triggerProxyListRefresh({ generation }).catch(() => {});
      }
    } else if (updates.proxyMaxLatencyMs !== undefined) {
      triggerProxyListRefresh({ generation }).catch(() => {});
    }
    return await GET(request);
  } catch (error) {
    console.error("Error patching proxy list:", error);
    return NextResponse.json({ error: "Failed to update proxy list" }, { status: 500 });
  }
}
