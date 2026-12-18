// Fail-open commit (peek deadline) followed by a dead stream must fail over to the
// next combo candidate inside the same SSE response instead of erroring the client.
import { afterEach, describe, it, expect, vi } from "vitest";
import { handleComboChat, resetComboModelCooldowns } from "../../open-sse/services/combo.js";
import { EMPTY_PEEK_DEADLINE_MS } from "../../open-sse/config/runtimeConfig.js";

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  appendRequestLog: vi.fn(async () => {}),
  trackPendingRequest: vi.fn(),
}));

const enc = new TextEncoder();
const LOG = { line: vi.fn(), errorLine: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const ROLE = `data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n`;
const REASONING = `data: {"id":"x","choices":[{"index":0,"delta":{"reasoning_content":"thinking..."},"finish_reason":null}]}\n\n`;
const C = (t) => `data: {"id":"x","choices":[{"index":0,"delta":{"content":"${t}"},"finish_reason":null}]}\n\n`;
const STOP = `data: {"id":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n`;
const DONE = `data: [DONE]\n\n`;
// What pipeWithDisconnect's onAbortTerminal appends after the stall watchdog fires.
const STALL = `data: {"error":{"message":"stream stall timeout","type":"timeout"}}\n\n` + DONE;

function sseResponse(frames) {
  let i = 0;
  const body = new ReadableStream({
    pull(c) { if (i >= frames.length) { c.close(); return; } c.enqueue(enc.encode(frames[i++])); },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}
function manualResponse() {
  let ctrl;
  const body = new ReadableStream({ start(c) { ctrl = c; } });
  return {
    response: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    enqueue: (f) => ctrl.enqueue(enc.encode(f)),
    close: () => ctrl.close(),
  };
}
async function drain(stream) {
  const rd = stream.getReader(); const dec = new TextDecoder(); let out = "";
  for (;;) { const { done, value } = await rd.read(); if (done) return out; out += dec.decode(value, { stream: true }); }
}

afterEach(() => { vi.useRealTimers(); resetComboModelCooldowns(); });

async function commitFailOpen(first) {
  vi.useFakeTimers();
  const tried = [];
  const p = handleComboChat({
    body: { messages: [{ role: "user", content: "hi" }] },
    models: ["openai/m0", "openai/m1", "openai/m2"],
    handleSingleModel: async (_b, m) => { tried.push(m); return first(m); },
    log: LOG, comboName: `c-${Math.random()}`, comboStrategy: "fallback",
  });
  await vi.advanceTimersByTimeAsync(EMPTY_PEEK_DEADLINE_MS + 10);
  return { res: await p, tried };
}

describe("combo: fail-open commit then early stream death", () => {
  it("stall terminal frame before any content → next candidate's answer spliced in", async () => {
    const m0 = manualResponse();
    m0.enqueue(ROLE); m0.enqueue(REASONING);
    const { res, tried } = await commitFailOpen((m) =>
      m === "openai/m0" ? m0.response : sseResponse([ROLE, C("from-m1"), STOP, DONE]));
    expect(tried).toEqual(["openai/m0"]);

    const readP = drain(res.body);
    m0.enqueue(STALL); m0.close();                 // stall watchdog fires after commit
    const out = await readP;
    expect(tried).toEqual(["openai/m0", "openai/m1"]);
    expect(out).toContain("from-m1");
    expect(out).not.toContain("stream stall timeout");
  });

  it("once content reached the client the terminal frame passes through (no swap)", async () => {
    const m0 = manualResponse();
    m0.enqueue(ROLE);
    const { res, tried } = await commitFailOpen(() => m0.response);
    const readP = drain(res.body);
    m0.enqueue(C("from-m0"));
    m0.enqueue(STALL);
    m0.close();
    const out = await readP;
    expect(tried).toEqual(["openai/m0"]);
    expect(out).toContain("from-m0");
    expect(out).toContain("stream stall timeout");
  });

  it("every remaining candidate dies → terminal error frame, no hang", async () => {
    const m0 = manualResponse(); m0.enqueue(ROLE);
    const { res, tried } = await commitFailOpen((m) =>
      m === "openai/m0" ? m0.response : sseResponse([ROLE, STALL, DONE]));  // every candidate dies
    const readP = drain(res.body);
    m0.enqueue(STALL); m0.close();
    const out = await readP;
    expect(tried).toEqual(["openai/m0", "openai/m1", "openai/m2"]);
    expect(out).toContain("stream stall timeout");
  });
});
