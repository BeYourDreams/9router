import { NextResponse } from "next/server";
import { syncConfigToGist } from "@/lib/gistSync";
import { updateSettings } from "@/lib/localDb";

// Auth: dashboardGuard gates /api/settings* (see ./route.js).
export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function POST() {
  try {
    return NextResponse.json(await syncConfigToGist());
  } catch (error) {
    const message = String(error?.message || error).slice(0, 500);
    try { await updateSettings({ gistSyncLastError: message }); } catch { /* best effort */ }
    return NextResponse.json({ error: message || "Sync failed" }, { status: 500 });
  }
}
