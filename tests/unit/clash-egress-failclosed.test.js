import { describe, expect, it, vi } from "vitest";

// A clash subscription pool can only egress through the managed mihomo tunnel.
// When the core is not running there is no tunnel, and the resolver must not
// hand back a proxy-less config: that request would leave over the real IP.
vi.mock("@/models", () => ({
  getProxyPoolById: vi.fn(async (id) => ({
    id, type: "clash", isActive: true, proxyUrl: "https://sub.example/x", nodes: [],
  })),
}));

const { resolveConnectionProxyConfig } = await import("../../src/lib/network/connectionProxy.js");

describe("clash pool egress", () => {
  it("fails closed instead of dialing direct while the core is down", async () => {
    const cfg = await resolveConnectionProxyConfig({ proxyPoolId: "clash-1" });
    expect(cfg.proxyPoolId).toBe("clash-1");
    expect(cfg.connectionProxyUrl).toBe("");
    expect(cfg.strictProxy).toBe(true);
  });
});
