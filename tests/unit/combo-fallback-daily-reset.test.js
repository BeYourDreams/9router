// Fallback strategy remembers the member that last answered so the next
// request keeps prompt cache warm. That pointer is now day-scoped: after 00:00
// UTC (not local midnight) the combo starts again from its own configured
// order, so a stuck member cannot own the combo forever.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleComboChat, resetComboModelCooldowns, resetComboRotation } from "../../open-sse/services/combo.js";

const silentLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const MODELS = ["provider-a/model-a", "provider-b/model-b"];

const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
  status: 200,
  headers: { "content-type": "application/json" },
});
const requestScoped400 = () => new Response(JSON.stringify({ error: { message: "Request validation failed" } }), {
  status: 400,
  headers: { "content-type": "application/json" },
});

function run(handleSingleModel) {
  return handleComboChat({
    body: { messages: [{ role: "user", content: "hi" }] },
    models: MODELS,
    handleSingleModel,
    log: silentLog,
    comboName: "daily",
    comboStrategy: "fallback",
  });
}

describe("combo fallback — order resets daily", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetComboRotation();
    resetComboModelCooldowns();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetComboRotation();
  });

  it("remembers within a UTC day, then starts from the top after 00:00 UTC", async () => {
    vi.setSystemTime(new Date("2026-05-01T10:00:00Z"));

    // Day 1: first member rejects the request, second answers -> pointer = model-b.
    const day1 = vi.fn(async (_b, m) => (m === MODELS[0] ? requestScoped400() : ok()));
    expect((await run(day1)).status).toBe(200);
    expect(day1.mock.calls.map(([, m]) => m)).toEqual(MODELS);

    // Same day: the next request starts at the remembered member.
    const sameDay = vi.fn(async () => ok());
    expect((await run(sameDay)).status).toBe(200);
    expect(sameDay.mock.calls.map(([, m]) => m)).toEqual([MODELS[1]]);

    // Still the same UTC day (23:30Z is already the next local day east of UTC):
    // pointer kept.
    vi.setSystemTime(new Date("2026-05-01T23:30:00Z"));
    const late = vi.fn(async () => ok());
    expect((await run(late)).status).toBe(200);
    expect(late.mock.calls.map(([, m]) => m)).toEqual([MODELS[1]]);

    // Past 00:00 UTC: pointer dropped, order is the combo's own again.
    vi.setSystemTime(new Date("2026-05-02T00:05:00Z"));
    const nextDay = vi.fn(async (_b, m) => (m === MODELS[0] ? requestScoped400() : ok()));
    expect((await run(nextDay)).status).toBe(200);
    expect(nextDay.mock.calls.map(([, m]) => m)).toEqual(MODELS);
  });
});

describe("combo fallback — auto-switch must not pollute the fallback pointer", () => {
  beforeEach(() => {
    resetComboRotation();
    resetComboModelCooldowns();
  });
  afterEach(() => {
    resetComboRotation();
  });

  it("a vision model fronted by auto-switch does not become the fallback start", async () => {
    const MODELS2 = ["provider-a/text-model", "provider-b/vision-model"];
    const visionBody = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,abc" } }] }] };
    const textBody = { messages: [{ role: "user", content: "hi" }] };
    const run = (body, fn) => handleComboChat({
      body, models: MODELS2, handleSingleModel: fn, log: silentLog,
      comboName: "vision-combo", comboStrategy: "fallback",
    });
    const runVision = vi.fn(async () => ok());
    expect((await run(visionBody, runVision)).status).toBe(200);
    expect(runVision.mock.calls.map(([, m]) => m)).toEqual([MODELS2[1]]);

    const nextText = vi.fn(async () => ok());
    expect((await run(textBody, nextText)).status).toBe(200);
    expect(nextText.mock.calls.map(([, m]) => m)).toEqual([MODELS2[0]]);
  });
});
