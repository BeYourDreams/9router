import { NextResponse } from "next/server";
import { restoreConfigFromGist } from "@/lib/gistSync";
import { updateSettings } from "@/lib/localDb";

// Replaces the local database with the gist copy — destructive, so the UI asks
// for confirmation. Auth: dashboardGuard gates /api/settings* (see ../route.js).
export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function POST() {
  try {
    return NextResponse.json(await restoreConfigFromGist());
  } catch (error) {
    const message = String(error?.message || error).slice(0, 500);
    try { await updateSettings({ gistSyncLastError: message }); } catch { /* best effort */ }
    return NextResponse.json({ error: message || "Restore failed" }, { status: 500 });
  }
}
