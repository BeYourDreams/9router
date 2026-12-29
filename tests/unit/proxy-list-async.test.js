import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as localDb from "../../src/lib/localDb.js";
import * as proxyTest from "../../src/lib/network/proxyTest.js";

const fetcher = await import("../../src/lib/proxyListFetcher.js");

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

describe("proxy list async parallel refresh", () => {
  beforeEach(async () => {
    fetcher.invalidateProxyListRefresh();
    await localDb.clearProxyListEntries();
  });

  afterEach(async () => {
    // Wait for any background probe to finish before the next test touches SQLite.
    for (let i = 0; i < 300 && fetcher.isProxyListRefreshing(); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    vi.restoreAllMocks();
  });

  it("probes all discovered proxies concurrently without a count cap", async () => {
    const urls = Array.from({ length: 60 }, (_, i) => `http://10.0.0.${i}:8080`);
    vi.spyOn(localDb, "getSettings").mockResolvedValue({
      proxyListUrls: ["https://example.com/list.json"],
      proxyMaxLatencyMs: 3000,
    });
    let inFlight = 0;
    let peak = 0;
    vi.spyOn(proxyTest, "testProxyUrl").mockImplementation(async ({ proxyUrl }) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return { ok: true, status: 200, elapsedMs: 50 };
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify(urls.map((proxyUrl) => ({ ip: proxyUrl.slice(7).split(":")[0], port: 8080, protocol: "http" }))),
    });
    try {
      const res = await fetcher.refreshProxyList();
      expect(res.probes).toHaveLength(60);
      expect(res.active).toBe(60);
      expect(peak).toBeGreaterThan(20);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("removeProxyListUrl can remove the last source without resurrecting defaults", async () => {
    await localDb.updateSettings({ proxyListUrls: ["https://example.com/only.json"] });
    const res = await fetcher.removeProxyListUrl("https://example.com/only.json");
    expect(res.removed).toBe(true);
    expect(res.urls).toEqual([]);
    expect((await localDb.getSettings()).proxyListUrls).toEqual([]);
  });

  it("triggerProxyListRefresh returns immediately and ignores a superseded pass", async () => {
    const slowFetch = deferred();
    vi.spyOn(localDb, "getSettings").mockResolvedValue({
      proxyListUrls: ["https://example.com/slow.json"],
      proxyMaxLatencyMs: 3000,
    });
    vi.spyOn(fetcher, "fetchAndParseProxies").mockImplementation(() => slowFetch.promise);
    vi.spyOn(proxyTest, "testProxyUrl").mockResolvedValue({ ok: true, status: 200, elapsedMs: 50 });
    const started = Date.now();
    await fetcher.triggerProxyListRefresh();
    expect(Date.now() - started).toBeLessThan(200);
    // Wait for the just-started pass to enter its fetch phase before invalidating.
    for (let i = 0; i < 100 && !fetcher.isProxyListRefreshing(); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(fetcher.isProxyListRefreshing()).toBe(true);
    const generation = fetcher.invalidateProxyListRefresh();
    expect((await fetcher.triggerProxyListRefresh({ wait: true, generation })).skipped).toBe(true);
    const settled = fetcher.triggerProxyListRefresh({ wait: true });
    slowFetch.resolve([{ proxyUrl: "http://1.2.3.4:8080", name: "x", sourceUrl: "https://example.com/slow.json" }]);
    await settled;
    expect(await localDb.getProxyListEntries()).toEqual([]);
  });
});
