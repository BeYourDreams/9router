// Regression: Clash subscription pools must only store nodes from their own
// subscription, not the merged node set of the shared POOL group.
import { describe, expect, it, vi } from "vitest";
import { splitClashNodesByPool } from "../../src/lib/network/clashCore.js";

describe("splitClashNodesByPool", () => {
  it("scopes the tested node list to each provider's own nodes", async () => {
    const providers = {
      emzclash: ["emz-1", "emz-2"],
      sunmiao4458: ["sun-1"],
    };
    vi.stubGlobal("fetch", async (url) => {
      const name = decodeURIComponent(String(url).split("/providers/proxies/")[1]?.split("?")[0] || "");
      return {
        ok: true,
        status: 200,
        json: async () => ({ proxies: (providers[name] || []).map((n) => ({ name: n })) }),
      };
    });
    try {
      const nodes = [
        { name: "emz-1", delay: 100, alive: true },
        { name: "sun-1", delay: 200, alive: true },
        { name: "emz-2", delay: 300, alive: true },
      ];
      const byPool = await splitClashNodesByPool(nodes, ["emzclash", "sunmiao4458"]);
      expect(byPool.emzclash.map((n) => n.name)).toEqual(["emz-1", "emz-2"]);
      expect(byPool.sunmiao4458.map((n) => n.name)).toEqual(["sun-1"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
