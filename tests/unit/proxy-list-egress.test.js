import { describe, it, expect, vi } from "vitest";

const { PROXY_LIST_POOL_ID, filterUsableProxyPoolIds, resolveConnectionProxyConfig }
  = await import("../../src/lib/network/connectionProxy.js");
const localDb = await import("../../src/lib/localDb.js");
const models = await import("@/models");

describe("standalone proxy list egress", () => {
  it("includes the virtual proxy list pool only when alive entries exist", async () => {
    await localDb.replaceProxyListEntries([
      { proxyUrl: "http://1.1.1.1:8080", latencyMs: 120, alive: true },
      { proxyUrl: "http://2.2.2.2:8080", latencyMs: 900, alive: true },
      { proxyUrl: "http://3.3.3.3:8080", latencyMs: null, alive: false },
    ]);
    const pools = [{
      id: PROXY_LIST_POOL_ID,
      name: "Proxy List (auto refresh)",
      proxyUrl: "proxy-list://auto",
      type: "proxyList",
      isActive: true,
      strictProxy: true,
    }];
    expect(await filterUsableProxyPoolIds(pools)).toEqual([PROXY_LIST_POOL_ID]);

    vi.spyOn(models, "getProxyPoolById").mockResolvedValue({
      id: PROXY_LIST_POOL_ID,
      name: "Proxy List (auto refresh)",
      proxyUrl: "proxy-list://auto",
      type: "proxyList",
      isActive: true,
      strictProxy: true,
    });
    const cfg = await resolveConnectionProxyConfig({ proxyPoolId: PROXY_LIST_POOL_ID });
    vi.restoreAllMocks();
    expect(cfg.connectionProxyUrl).toBe("http://1.1.1.1:8080");
    expect(cfg.proxyListFallbackUrls).toEqual(["http://2.2.2.2:8080"]);
    expect(cfg.strictProxy).toBe(true);

    await localDb.replaceProxyListEntries([]);
    expect(await filterUsableProxyPoolIds(pools)).toEqual([]);
  });
});
