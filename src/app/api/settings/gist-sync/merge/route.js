import { NextResponse } from "next/server";
import { mergeConfigFromGist } from "@/lib/gistSync";
import { updateSettings } from "@/lib/localDb";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function POST() {
  try {
    return NextResponse.json(await mergeConfigFromGist());
  } catch (error) {
    const message = String(error?.message || error).slice(0, 500);
    try { await updateSettings({ gistSyncLastError: message }); } catch { /* best effort */ }
    return NextResponse.json({ error: message || "Merge failed" }, { status: 500 });
  }
}
