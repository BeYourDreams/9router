import { describe, expect, it } from "vitest";
import { FILTERS } from "../../src/app/api/providers/suggested-models/filters.js";
import { cacheKey } from "../../src/shared/utils/providerModelsFetcher.js";

// The oc / ocfv2 lanes share one upstream catalogue endpoint but must keep
// separate filter registrations and separate client cache entries, so either
// lane can diverge without touching the other.
describe("opencode free / v2 fetcher split", () => {
  const SAMPLE = [
    { id: "iceman-free" },
    { id: "big-pickle" },
    { id: "deepseek-v4-flash-free" }, // dead upstream
    { id: "gpt-5.5" }, // paid
  ];

  it("registers a filter per lane, both backed by the shared body", () => {
    expect(FILTERS["opencode-free"]).toBeTypeOf("function");
    expect(FILTERS["opencode-free-v2"]).toBeTypeOf("function");
    expect(FILTERS["opencode-free"](SAMPLE)).toEqual([
      { id: "iceman-free", name: "iceman-free" },
      { id: "big-pickle", name: "big-pickle" },
    ]);
    expect(FILTERS["opencode-free-v2"](SAMPLE)).toEqual(FILTERS["opencode-free"](SAMPLE));
  });

  it("keeps the client cache separate per type even for the same url", () => {
    const oc = { url: "https://opencode.ai/zen/v1/models", type: "opencode-free" };
    const ocfv2 = { url: "https://opencode.ai/zen/v1/models", type: "opencode-free-v2" };
    expect(cacheKey(oc)).not.toBe(cacheKey(ocfv2));
    expect(cacheKey(oc)).toBe(cacheKey({ ...oc }));
    expect(cacheKey({ url: "https://x/v1/models", type: "opencode-free" })).not.toBe(cacheKey(oc));
  });
});
