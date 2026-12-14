// Regression: one timeout used to cover both the prefill phase and the idle gap
// after the first byte. Raising the idle cap for slow reasoning streams also
// made prefill stall for that long; the two deadlines are now separate.
import { afterEach, describe, expect, it, vi } from "vitest";
import { pipeWithDisconnect } from "../../open-sse/utils/streamHandler.js";

const enc = new TextEncoder();

function harness({ stallTimeoutMs = 30, firstChunkTimeoutMs = 100 } = {}) {
  const errors = [];
  const aborts = [];
  const terminals = [];
  let disconnected = false;
  let upstream;
  const body = new ReadableStream({ start(c) { upstream = c; } });
  const controller = {
    startTime: Date.now(),
    signal: new AbortController().signal,
    isConnected: () => !disconnected,
    handleComplete: () => { disconnected = true; },
    handleDisconnect: () => { disconnected = true; },
    handleError: (e) => { if (!disconnected) { disconnected = true; errors.push(e?.message); } },
    abort: () => { aborts.push(Date.now()); upstream.error(new Error("aborted")); },
  };
  const stream = pipeWithDisconnect(
    new Response(body), new TransformStream(), controller,
    (msg) => { terminals.push(msg); return enc.encode("terminal:" + msg); },
    stallTimeoutMs, firstChunkTimeoutMs,
  );
  const reader = stream.getReader();
  return {
    errors, aborts, terminals,
    pending: reader.read(),
    feed: (s) => upstream.enqueue(enc.encode(s)),
    close: () => upstream.close(),
  };
}

afterEach(() => vi.useRealTimers());

describe("pipeWithDisconnect — split TTFT / idle watchdog", () => {
  it("uses the TTFT window before the first byte", async () => {
    vi.useFakeTimers();
    const h = harness();
    await vi.advanceTimersByTimeAsync(99);
    expect(h.errors).toEqual([]);
    expect(h.aborts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.errors).toEqual(["first chunk timeout"]);
    expect(h.aborts).toHaveLength(1);
    expect(await h.pending).toEqual({ done: false, value: enc.encode("terminal:first chunk timeout") });
  });

  it("switches to the short idle window once bytes arrive", async () => {
    vi.useFakeTimers();
    const h = harness();
    await vi.advanceTimersByTimeAsync(50);
    h.feed("chunk");
    await vi.advanceTimersByTimeAsync(29);
    expect(h.errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.errors).toEqual(["stream stall timeout"]);
    expect(h.terminals).toEqual(["stream stall timeout"]);
  });

  it("disarms the timer when the upstream stream ends", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.feed("done");
    h.close();
    expect(await h.pending).toEqual({ done: false, value: enc.encode("done") });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.errors).toEqual([]);
    expect(h.aborts).toHaveLength(0);
  });
});
