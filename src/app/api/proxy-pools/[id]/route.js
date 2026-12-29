import { NextResponse } from "next/server";
import { PROXY_LIST_POOL_ID } from "@/lib/network/connectionProxy";
import {
  deleteProxyPool,
  getProviderConnections,
  getProxyPoolById,
  updateProviderConnection,
  updateProxyPool,
} from "@/models";

function normalizeProxyPoolUpdate(body = {}) {
  const updates = {};

  if (Object.prototype.hasOwnProperty.call(body, "name")) {
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name) {
      return { error: "Name is required" };
    }
    updates.name = name;
  }

  if (Object.prototype.hasOwnProperty.call(body, "proxyUrl")) {
    const proxyUrl = typeof body?.proxyUrl === "string" ? body.proxyUrl.trim() : "";
    if (!proxyUrl) {
      return { error: "Proxy URL is required" };
    }
    updates.proxyUrl = proxyUrl;
  }

  if (Object.prototype.hasOwnProperty.call(body, "noProxy")) {
    updates.noProxy = typeof body?.noProxy === "string" ? body.noProxy.trim() : "";
  }

  if (Object.prototype.hasOwnProperty.call(body, "isActive")) {
    updates.isActive = body?.isActive === true;
  }

  if (Object.prototype.hasOwnProperty.call(body, "strictProxy")) {
    updates.strictProxy = body?.strictProxy === true;
  }

  if (Object.prototype.hasOwnProperty.call(body, "type")) {
    const validTypes = ["http", "vercel", "cloudflare", "deno", "netlify", "clash", "json", "subscription"];
    const rawType = validTypes.includes(body?.type) ? body.type : "http";
    updates.type = rawType === "subscription" ? "clash" : rawType;
  }

  return { updates };
}

function countBoundConnections(connections = [], proxyPoolId) {
  return connections.filter((connection) => connection?.providerSpecificData?.proxyPoolId === proxyPoolId).length;
}

// GET /api/proxy-pools/[id] - Get proxy pool
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    if (id === PROXY_LIST_POOL_ID) {
      const { getSettings, getAliveProxyListEntries } = await import("@/models");
      const settings = await getSettings();
      const alive = await getAliveProxyListEntries(settings.proxyMaxLatencyMs || 3000);
      return NextResponse.json({ proxyPool: {
        id: PROXY_LIST_POOL_ID,
        name: "Proxy List (auto refresh)",
        proxyUrl: "proxy-list://auto",
        type: "proxyList",
        isActive: settings.proxyListEnabled !== false && alive.length > 0,
        strictProxy: settings.proxyListStrictProxy === true,
        testStatus: alive.length > 0 ? "active" : "error",
        virtual: true,
      } });
    }
    const proxyPool = await getProxyPoolById(id);

    if (!proxyPool) {
      return NextResponse.json({ error: "Proxy pool not found" }, { status: 404 });
    }

    return NextResponse.json({ proxyPool });
  } catch (error) {
    console.log("Error fetching proxy pool:", error);
    return NextResponse.json({ error: "Failed to fetch proxy pool" }, { status: 500 });
  }
}

// PUT /api/proxy-pools/[id] - Update proxy pool
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    if (id === PROXY_LIST_POOL_ID) {
      const body = await request.json().catch(() => ({}));
      const { getSettings, updateSettings } = await import("@/models");
      const updates = {};
      if (Object.prototype.hasOwnProperty.call(body, "isActive")) updates.proxyListEnabled = body.isActive === true;
      if (Object.prototype.hasOwnProperty.call(body, "strictProxy")) updates.proxyListStrictProxy = body.strictProxy === true;
      await updateSettings(updates);
      const settings = await getSettings();
      const alive = await (await import("@/models")).getAliveProxyListEntries(settings.proxyMaxLatencyMs || 3000);
      return NextResponse.json({ proxyPool: {
        id: PROXY_LIST_POOL_ID,
        name: "Proxy List (auto refresh)",
        proxyUrl: "proxy-list://auto",
        type: "proxyList",
        isActive: settings.proxyListEnabled !== false && alive.length > 0,
        strictProxy: settings.proxyListStrictProxy === true,
        testStatus: alive.length > 0 ? "active" : "error",
        virtual: true,
      } });
    }
    const existing = await getProxyPoolById(id);

    if (!existing) {
      return NextResponse.json({ error: "Proxy pool not found" }, { status: 404 });
    }

    const body = await request.json();
    const normalized = normalizeProxyPoolUpdate(body);

    if (normalized.error) {
      return NextResponse.json({ error: normalized.error }, { status: 400 });
    }

    const updated = await updateProxyPool(id, normalized.updates);
    return NextResponse.json({ proxyPool: updated });
  } catch (error) {
    console.log("Error updating proxy pool:", error);
    return NextResponse.json({ error: "Failed to update proxy pool" }, { status: 500 });
  }
}

// DELETE /api/proxy-pools/[id] - Delete proxy pool
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    if (id === PROXY_LIST_POOL_ID) {
      return NextResponse.json({ error: "Proxy List is managed automatically" }, { status: 400 });
    }
    const existing = await getProxyPoolById(id);

    if (!existing) {
      return NextResponse.json({ error: "Proxy pool not found" }, { status: 404 });
    }

    const connections = await getProviderConnections();
    const boundConnections = connections.filter((connection) => connection?.providerSpecificData?.proxyPoolId === id);
    const boundConnectionCount = boundConnections.length;

    if (boundConnectionCount > 0) {
      const force = request.nextUrl?.searchParams?.get("force") === "true"
        || request.nextUrl?.searchParams?.get("unbind") === "true";
      if (!force) {
        return NextResponse.json(
          {
            error: "Proxy pool is currently in use",
            boundConnectionCount,
          },
          { status: 409 }
        );
      }

      for (const connection of boundConnections) {
        const providerSpecificData = { ...(connection.providerSpecificData || {}) };
        delete providerSpecificData.proxyPoolId;
        await updateProviderConnection(connection.id, { providerSpecificData });
      }
    }

    await deleteProxyPool(id);
    return NextResponse.json({ success: true, unboundConnectionCount: boundConnectionCount });
  } catch (error) {
    console.log("Error deleting proxy pool:", error);
    return NextResponse.json({ error: "Failed to delete proxy pool" }, { status: 500 });
  }
}
