import { NextResponse } from "next/server";
import { verifyDashboardPassword } from "@/lib/auth/dashboardSession";
import { syncConfigToGist } from "@/lib/gistSync";
import { updateSettings } from "@/lib/db/repos/settingsRepo.js";

const CLI_TOKEN_HEADER = "x-9r-cli-token";
const PASSWORD_HEADER = "x-9r-password";

function isCliRequest(request) {
  return Boolean(request.headers.get(CLI_TOKEN_HEADER));
}

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function POST(request) {
  try {
    if (!isCliRequest(request) && !(await verifyDashboardPassword(request.headers.get(PASSWORD_HEADER)))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const result = await syncConfigToGist();
    return NextResponse.json(result);
  } catch (error) {
    // record error
    try { await updateSettings({ gistSyncLastError: String(error?.message || error).slice(0, 500) }); } catch {}
    return NextResponse.json({ error: error?.message || "Sync failed" }, { status: 500 });
  }
}
