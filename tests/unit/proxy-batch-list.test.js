import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { parseProxyListText, parseProxiesFromJson, refreshProxyList, getDiscoveredProxyCandidates } from "../../src/lib/proxyListFetcher.js";
import { isClashSubscriptionPool } from "../../src/lib/clashScheduler.js";
import * as localDb from "../../src/lib/localDb.js";
import * as proxyTest from "../../src/lib/network/proxyTest.js";
import * as models from "@/models";

describe("batch proxy list parsing", () => {
  beforeEach(async () => {
    await localDb.clearProxyListEntries();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses JSON free proxy lists and skips unsupported SOCKS entries", () => {
    const out = parseProxyListText(JSON.stringify([
      { ip: "1.2.3.4", port: 8080, protocol: "http" },
      { ip: "5.6.7.8", port: 1080, protocol: "socks5" },
      { ip: "9.10.11.12", port: 1080, protocol: "socks4" },
    ]));
    expect(out.map((p) => p.proxyUrl)).toEqual(["http://1.2.3.4:8080"]);
  });

  it("parses plain-text lines and comments", () => {
    const out = parseProxyListText("# comment\n1.2.3.4:8080\nhttp://user:pass@5.6.7.8:3128\n1.2.3.4:8080\n");
    expect(out.map((p) => p.proxyUrl)).toEqual(["http://1.2.3.4:8080", "http://user:pass@5.6.7.8:3128"]);
  });

  it("treats clash and legacy subscription types as batch subscriptions", () => {
    expect(isClashSubscriptionPool({ type: "clash" })).toBe(true);
    expect(isClashSubscriptionPool({ type: "subscription" })).toBe(true);
    expect(isClashSubscriptionPool({ type: "http" })).toBe(false);
  });

  it("names parsed proxies by address instead of random proxy-* ids", () => {
    const out = parseProxiesFromJson([{ ip: "1.2.3.4", port: 8080, protocol: "http" }]);
    expect(out[0].name).toBe("list-1.2.3.4_8080");
  });

  it("refreshProxyList persists latency-tested entries without creating pool rows", async () => {
    vi.spyOn(localDb, "getSettings").mockResolvedValue({
      proxyListUrls: ["https://example.com/list.json"],
      proxyMaxLatencyMs: 3000,
      proxyListProbeLimit: 100,
    });
    const createSpy = vi.spyOn(models, "createProxyPool");
    const updateSpy = vi.spyOn(models, "updateProxyPool");
    const getPoolsSpy = vi.spyOn(models, "getProxyPools");
    vi.spyOn(proxyTest, "testProxyUrl").mockImplementation(async ({ proxyUrl }) => ({
      ok: proxyUrl === "http://1.2.3.4:8080",
      status: 200,
      elapsedMs: 120,
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify([
        { ip: "1.2.3.4", port: 8080, protocol: "http" },
        { ip: "5.6.7.8", port: 1080, protocol: "socks5" },
      ]),
    });
    try {
      const res = await refreshProxyList();
      expect(res.created).toBe(0);
      expect(res.active).toBe(1);
      expect(res.probes[0].name).toBe("list-1.2.3.4_8080");
      expect(await getDiscoveredProxyCandidates()).toEqual([
        expect.objectContaining({ proxyUrl: "http://1.2.3.4:8080", alive: true, latencyMs: 120 }),
      ]);
      expect(createSpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
      expect(getPoolsSpy).not.toHaveBeenCalled();
      // A subsequent getSettings (fresh process) still sees the discovered entry.
      expect((await localDb.getAliveProxyListEntries(3000)).map((e) => e.proxyUrl))
        .toEqual(["http://1.2.3.4:8080"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
