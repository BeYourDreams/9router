import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { PROXY_LIST_POOL_ID } from "@/lib/network/connectionProxy";

export const dynamic = "force-dynamic";

/**
 * Synthetic proxy pool row for the standalone proxy list, so connections and
 * no-auth rotation can select it exactly like any other pool without ever
 * inserting thousands of rows into proxyPools.
 */
export async function GET() {
  const settings = await getSettings();
  const pool = {
    id: PROXY_LIST_POOL_ID,
    name: "Proxy List (auto refresh)",
    proxyUrl: "proxy-list://auto",
    noProxy: "",
    type: "proxyList",
    isActive: settings.proxyListEnabled !== false,
    strictProxy: false,
    testStatus: "active",
    boundConnectionCount: 0,
    virtual: true,
  };
  return NextResponse.json({ proxyPool: pool });
}
