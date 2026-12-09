import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { normalizeGistIntervalMinutes } from "@/lib/gistSync";

// Auth: dashboardGuard already gates `/api/settings*` (JWT session, requireLogin=false,
// or the local CLI token), so no password re-auth here — same trust level as the
// rest of /api/settings. The token itself is only ever returned masked.
export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  try {
    const s = await getSettings();
    const token = String(s.gistSyncToken || "");
    return NextResponse.json({
      gistSyncAutoUploadEnabled: s.gistSyncAutoUploadEnabled === true,
      gistSyncAutoDownloadEnabled: s.gistSyncAutoDownloadEnabled === true,
      gistSyncTokenSet: Boolean(token.trim()),
      gistSyncTokenMasked: token ? token.slice(0, 4) + "..." + token.slice(-4) : "",
      gistSyncId: s.gistSyncId || "",
      gistSyncFilename: s.gistSyncFilename || "9router-config.json",
      gistSyncIntervalMinutes: normalizeGistIntervalMinutes(s.gistSyncIntervalMinutes),
      gistSyncLastUploadAt: s.gistSyncLastUploadAt || "",
      gistSyncLastDownloadAt: s.gistSyncLastDownloadAt || "",
      gistSyncLastError: s.gistSyncLastError || "",
      gistSyncPasswordSet: Boolean(String(s.gistSyncPassword || "").trim()),
    });
  } catch (error) {
    return NextResponse.json({ error: error?.message || "Failed" }, { status: 500 });
  }
}

export async function PATCH(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const updates = {};
    if (typeof body.gistSyncAutoUploadEnabled === "boolean") updates.gistSyncAutoUploadEnabled = body.gistSyncAutoUploadEnabled;
    if (typeof body.gistSyncAutoDownloadEnabled === "boolean") updates.gistSyncAutoDownloadEnabled = body.gistSyncAutoDownloadEnabled;
    // compat: old client
    if (typeof body.gistSyncEnabled === "boolean" && body.gistSyncAutoUploadEnabled === undefined) {
      updates.gistSyncAutoUploadEnabled = body.gistSyncEnabled;
    }
    if (typeof body.gistSyncToken === "string") updates.gistSyncToken = body.gistSyncToken.trim();
    if (typeof body.gistSyncPassword === "string") updates.gistSyncPassword = body.gistSyncPassword;
    if (typeof body.gistSyncId === "string") updates.gistSyncId = body.gistSyncId.trim();
    if (typeof body.gistSyncFilename === "string" && body.gistSyncFilename.trim()) {
      updates.gistSyncFilename = body.gistSyncFilename.trim();
    }
    if (body.gistSyncIntervalMinutes !== undefined) {
      updates.gistSyncIntervalMinutes = normalizeGistIntervalMinutes(body.gistSyncIntervalMinutes);
    }
    // 二选一: auto-upload and auto-download are mutually exclusive — enabling one
    // turns the other off, so a tick never imports the config it just uploaded.
    if (updates.gistSyncAutoUploadEnabled === true) updates.gistSyncAutoDownloadEnabled = false;
    else if (updates.gistSyncAutoDownloadEnabled === true) updates.gistSyncAutoUploadEnabled = false;
    const next = await updateSettings(updates);
    return NextResponse.json({
      ok: true,
      gistSyncAutoUploadEnabled: next.gistSyncAutoUploadEnabled === true,
      gistSyncAutoDownloadEnabled: next.gistSyncAutoDownloadEnabled === true,
    });
  } catch (error) {
    return NextResponse.json({ error: error?.message || "Failed" }, { status: 500 });
  }
}
