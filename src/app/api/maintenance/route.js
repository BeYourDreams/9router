import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import {
  readMaintenanceSchedule,
  runResetCombos,
  runWatchProviders,
} from "@/lib/maintenanceScheduler";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// GET /api/maintenance - current schedule + what the next run would act on.
export async function GET() {
  try {
    const settings = await getSettings();
    return NextResponse.json({ schedule: readMaintenanceSchedule(settings) }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// POST /api/maintenance  body: { run: "reset" | "watch" } - run one half now,
// ignoring its interval (the Settings page's "Run now" buttons).
export async function POST(request) {
  try {
    const { run } = await request.json();
    const settings = await getSettings();
    const forced = (cfg) => ({ ...settings, maintenanceSchedule: { ...(settings.maintenanceSchedule || {}), ...cfg } });
    let ran = false;
    if (run === "reset") {
      ran = await runResetCombos(forced({ resetCombos: { ...settings.maintenanceSchedule?.resetCombos, enabled: true, lastRunAt: "" } }));
    } else if (run === "watch") {
      ran = await runWatchProviders(forced({ watchProviders: { ...settings.maintenanceSchedule?.watchProviders, enabled: true, lastRunAt: "" } }));
    } else {
      return NextResponse.json({ error: "run must be \"reset\" or \"watch\"" }, { status: 400 });
    }
    const next = await getSettings();
    return NextResponse.json({ ran, schedule: readMaintenanceSchedule(next) });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

