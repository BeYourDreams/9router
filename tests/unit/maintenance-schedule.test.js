import { describe, expect, it } from "vitest";
import {
  HOUR_MS,
  readMaintenanceSchedule,
  isDue,
  pinNewModelToCombos,
  diffNewModelIds,
} from "@/lib/maintenanceScheduler.js";

describe("scheduled maintenance: settings shape", () => {
  it("defaults both halves to off and normalizes junk hours", () => {
    const s = readMaintenanceSchedule({});
    expect(s.resetCombos).toEqual({ enabled: false, intervalHours: 24, lastRunAt: "" });
    expect(s.watchProviders.enabled).toBe(false);
    expect(s.watchProviders.intervalHours).toBe(6);
    expect(readMaintenanceSchedule({ maintenanceSchedule: { resetCombos: { intervalHours: 0 } } }).resetCombos.intervalHours).toBe(1);
    expect(readMaintenanceSchedule({ maintenanceSchedule: { resetCombos: { intervalHours: "abc" } } }).resetCombos.intervalHours).toBe(24);
  });

  it("keeps only the providers toggled on", () => {
    const s = readMaintenanceSchedule({ maintenanceSchedule: { watchProviders: { connections: { a: true, b: false } } } });
    expect(s.watchProviders.connections).toEqual({ a: true });
  });
});

describe("scheduled maintenance: interval gate", () => {
  const now = Date.parse("2026-12-22T12:00:00.000Z");

  it("runs when never run, or once the interval elapsed", () => {
    expect(isDue("", 6, now)).toBe(true);
    expect(isDue("not-a-date", 6, now)).toBe(true);
    expect(isDue(new Date(now - 5 * HOUR_MS).toISOString(), 6, now)).toBe(false);
    expect(isDue(new Date(now - 6 * HOUR_MS).toISOString(), 6, now)).toBe(true);
  });
});

describe("scheduled maintenance: new-model handling", () => {
  it("announces a model once, even after it leaves the catalogue", () => {
    expect(diffNewModelIds(undefined, ["a", "b"])).toEqual(["a", "b"]);
    expect(diffNewModelIds(["a", "b"], ["a", "b", "c"])).toEqual(["c"]);
    // Rotated away, then back: already seen, so not re-announced.
    expect(diffNewModelIds(["a", "b", "c"], ["a", "b"])).toEqual([]);
  });

  it("appends a new model to the bottom of every combo, skipping duplicates", () => {
    const combos = [
      { id: "1", name: "mixed", models: ["ocfv2/iceman-free", "openai/gpt-5"] },
      { id: "2", name: "other", models: ["openai/gpt-5"] },
      { id: "3", name: "already", models: ["ocfv2/beam-free", "openai/gpt-5"] },
    ];
    const changed = pinNewModelToCombos(combos, "ocfv2", "beam-free");
    // Combo 3 already has it; combos 1 and 2 get it appended at the bottom.
    expect(changed.map((c) => c.id)).toEqual(["1", "2"]);
    expect(changed[0].models).toEqual(["ocfv2/iceman-free", "openai/gpt-5", "ocfv2/beam-free"]);
    expect(changed[1].models).toEqual(["openai/gpt-5", "ocfv2/beam-free"]);
    // The input is not mutated.
    expect(combos[0].models).toEqual(["ocfv2/iceman-free", "openai/gpt-5"]);
  });
});

