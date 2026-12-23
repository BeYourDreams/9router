// Round rotation ("direct first, last success next") with a clash subscription
// pool configured. A clash pool can only egress through the managed mihomo
// tunnel; when the core is not running it must be skipped, not selected and
// then dialed direct (that would leak the real IP past a configured proxy).
import { beforeEach, describe, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({
  pools: [
    { id: "clash1", name: "Clash", type: "clash", proxyUrl: "https://sub.example/x", isActive: true, nodes: [] },
    { id: "http1", name: "HTTP", type: "http", proxyUrl: "http://127.0.0.1:2", isActive: true },
  ],
  attempts: [],
  failDirect: 0,
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ providerStrategies: { "opencode-free-v2": { rotateStrategy: "round-robin" } } }),
  getProxyPools: async () => fx.pools,
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
  getCombos: async () => [],
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/models", () => ({
  getProxyPoolById: async (id) => fx.pools.find((p) => p.id === id) || null,
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async () => ({ provider: "opencode-free-v2", model: "iceman-free" }),
  getComboModels: async () => null,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("open-sse/handlers/chatCore.js", () => ({
  handleChatCore: async ({ credentials, onRequestSuccess }) => {
    const id = credentials?.providerSpecificData?.connectionProxyPoolId || "direct";
    fx.attempts.push(id);
    if (id === "direct" && fx.failDirect > 0) {
      fx.failDirect -= 1;
      return { success: false, status: 429, error: "rate limited", response: new Response("rate limited", { status: 429 }) };
    }
    await onRequestSuccess?.();
    return { success: true, response: new Response("ok", { status: 200 }) };
  },
}));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

const chatRequest = () => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "opencode-free-v2/iceman-free",
    messages: [{ role: "user", content: "hi" }],
  }),
});

beforeEach(() => { fx.attempts = []; fx.failDirect = 0; });

describe("round rotation with a clash pool whose core is down", () => {
  it("serves the request direct-first as usual", async () => {
    const res = await handleChat(chatRequest());
    expect(res.status).toBe(200);
    expect(fx.attempts).toEqual(["direct"]);
  });

  it("skips the tunnel-less clash pool instead of hard-failing or dialing direct", async () => {
    fx.failDirect = 1;
    const res = await handleChat(chatRequest());
    expect(res.status).toBe(200);
    expect(fx.attempts).toEqual(["direct", "http1"]);
  });
});
