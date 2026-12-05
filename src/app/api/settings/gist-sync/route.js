import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { verifyDashboardPassword } from "@/lib/auth/dashboardSession";
import { syncConfigToGist } from "@/lib/gistSync";

const CLI_TOKEN_HEADER = "x-9r-cli-token";
const PASSWORD_HEADER = "x-9r-password";

function isCliRequest(request) {
  return Boolean(request.headers.get(CLI_TOKEN_HEADER));
}

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(request) {
  try {
    if (!isCliRequest(request) && !(await verifyDashboardPassword(request.headers.get(PASSWORD_HEADER)))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const s = await getSettings();
    // Do not expose token in full? Or expose masked? For now return as-is but UI can mask; better mask.
    return NextResponse.json({
      gistSyncEnabled: s.gistSyncEnabled === true,
      gistSyncTokenSet: Boolean((s.gistSyncToken || "").trim()),
      gistSyncTokenMasked: s.gistSyncToken ? (String(s.gistSyncToken).slice(0, 4) + "..." + String(s.gistSyncToken).slice(-4)) : "",
      gistSyncId: s.gistSyncId || "",
      gistSyncFilename: s.gistSyncFilename || "9router-config.json",
      gistSyncIntervalMinutes: s.gistSyncIntervalMinutes || 10,
      gistSyncLastAt: s.gistSyncLastAt || "",
      gistSyncLastError: s.gistSyncLastError || "",
    });
  } catch (error) {
    return NextResponse.json({ error: error?.message || "Failed" }, { status: 500 });
  }
}

export async function PATCH(request) {
  try {
    if (!isCliRequest(request) && !(await verifyDashboardPassword(request.headers.get(PASSWORD_HEADER)))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const body = await request.json().catch(() => ({}));
    const updates = {};
    if (typeof body.gistSyncEnabled === "boolean") updates.gistSyncEnabled = body.gistSyncEnabled;
    if (typeof body.gistSyncToken === "string") updates.gistSyncToken = body.gistSyncToken.trim();
    if (typeof body.gistSyncId === "string") updates.gistSyncId = body.gistSyncId.trim();
    if (typeof body.gistSyncFilename === "string" && body.gistSyncFilename.trim()) updates.gistSyncFilename = body.gistSyncFilename.trim();
    if (body.gistSyncIntervalMinutes !== undefined) updates.gistSyncIntervalMinutes = body.gistSyncIntervalMinutes;
    const next = await updateSettings(updates);
    return NextResponse.json({ ok: true, gistSyncEnabled: next.gistSyncEnabled === true });
  } catch (error) {
    return NextResponse.json({ error: error?.message || "Failed" }, { status: 500 });
  }
}
