// OpenCode Free v2 (Bun sidecar) with Clash subscription / proxy-list rotation:
// the pool's alive addresses are tried one by one in latency order; a dead or
// timed-out address is never spent a request. Only when every address in the
// pool fails does rotation move to the next pool.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({
  pools: [],
  entries: [],
  settings: { providerStrategies: { "opencode-free-v2": { rotateStrategy: "round-robin" } } },
  attempts: [],
  succeedOn: null,
  deadOn: new Set(),
  upstreamDown: false,
  selectedClash: [],
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => fx.settings,
  getProxyPools: async () => fx.pools,
  getProxyPoolById: async (id) => fx.pools.find((p) => p.id === id) || null,
  getAliveProxyListEntries: async () => fx.entries.filter((e) => e.alive),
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
const selectClashProxy = async (name) => { fx.selectedClash.push(name); };
vi.mock("@/lib/network/clashCore", () => ({
  createClashNodeAdvance: (nodes, selectFn, startAt) => {
    const alive = (nodes || []).filter((n) => n && n.alive === true).sort((a, b) => (a.delay ?? Infinity) - (b.delay ?? Infinity));
    const startIdx = startAt ? alive.findIndex((n) => n.name === startAt) : -1;
    let idx = startIdx >= 0 ? startIdx : -1;
    return {
      nodeOrder: alive.map((n) => n.name),
      currentKey: () => alive[idx]?.name || null,
      advance: async () => {
        while (idx + 1 < alive.length) {
          idx += 1;
          try { await selectFn(alive[idx].name); return true; } catch {}
        }
        return false;
      },
    };
  },
  getClashEgressConfig: (pool, startAt) => {
    const nodes = (pool && pool.nodes) || [];
    const order = globalThis.__createClashNodeAdvance(nodes).nodeOrder;
    const start = startAt || order[0] || null;
    const a = globalThis.__createClashNodeAdvance(nodes, selectClashProxy, start);
    let current = a.currentKey() || start;
    return {
      tunnelUrl: "http://127.0.0.1:7899",
      nodeOrder: order,
      currentKey: () => current,
      egressSelect: async () => { if (current) await selectClashProxy(current); },
      advance: async () => {
        const ok = await a.advance();
        if (ok) current = a.currentKey();
        return ok;
      },
      initialAdvance: async () => {
        if (!current) return false;
        try { await selectClashProxy(current); return true; } catch { return false; }
      },
    };
  },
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
    const psd = credentials?.providerSpecificData || {};
    const key = psd.egressCursor || psd.connectionProxyPoolId || "direct";
    fx.attempts.push(key);
    if (fx.succeedOn === key) {
      await onRequestSuccess?.();
      return { success: true, response: new Response("ok", { status: 200 }) };
    }
    if (fx.deadOn.has(key)) {
      return {
        success: false,
        status: 502,
        error: "egress unreachable",
        response: new Response("bad gateway", {
          status: 502,
          headers: { "x-9r-egress-failure": "1" },
        }),
      };
    }
    if (fx.upstreamDown) {
      return {
        success: false,
        status: 503,
        error: "upstream unavailable",
        response: new Response("unavailable", { status: 503 }),
      };
    }
    return {
      success: false,
      status: 429,
      error: "rate limited",
      response: new Response("rate limited", { status: 429 }),
    };
  },
}));

const { createClashNodeAdvance } = await import("../../src/lib/network/clashCore.js");
globalThis.__createClashNodeAdvance = createClashNodeAdvance;
const { handleChat } = await import("../../src/sse/handlers/chat.js");

const chatRequest = () => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "opencode-free-v2/iceman-free",
    messages: [{ role: "user", content: "hi" }],
  }),
});

const proxyListPool = {
  id: "__proxy_list__", name: "Proxy List", proxyUrl: "proxy-list://auto", type: "proxyList", isActive: true,
};

beforeEach(() => {
  fx.attempts = [];
  fx.selectedClash = [];
  fx.succeedOn = null;
  fx.deadOn = new Set();
  fx.upstreamDown = false;
  fx.entries = [];
  fx.pools = [];
});

describe("free v2 address rotation", () => {
  it("skips dead/timed-out proxy-list entries and walks the rest in latency order", async () => {
    fx.entries = [
      { proxyUrl: "http://slow:8080", latencyMs: 900, alive: true },
      { proxyUrl: "http://dead:8080", latencyMs: 40, alive: false }, // never spent a request
      { proxyUrl: "http://fast:8080", latencyMs: 120, alive: true },
    ];
    fx.pools = [proxyListPool];
    fx.settings = { providerStrategies: { "opencode-free-v2": { proxyPoolId: "__proxy_list__", rotateStrategy: "none" } } };
    fx.succeedOn = "http://slow:8080";
    const res = await handleChat(chatRequest());
    expect(res.status).toBe(200);
    expect(fx.attempts).toEqual(["http://fast:8080", "http://slow:8080"]);
    expect(fx.attempts).not.toContain("http://dead:8080");
  });

  it("advances on a timed-out address (502), not only on 429", async () => {
    fx.entries = [
      { proxyUrl: "http://1.1.1.1:8080", latencyMs: 100, alive: true },
      { proxyUrl: "http://2.2.2.2:8080", latencyMs: 200, alive: true },
    ];
    fx.pools = [proxyListPool];
    fx.settings = { providerStrategies: { "opencode-free-v2": { proxyPoolId: "__proxy_list__", rotateStrategy: "none" } } };
    fx.deadOn = new Set(["http://1.1.1.1:8080"]);
    fx.succeedOn = "http://2.2.2.2:8080";
    const res = await handleChat(chatRequest());
    expect(res.status).toBe(200);
    expect(fx.attempts).toEqual(["http://1.1.1.1:8080", "http://2.2.2.2:8080"]);
  });

  it("does not walk addresses when upstream itself is broken (no egress marker)", async () => {
    fx.entries = [
      { proxyUrl: "http://1.1.1.1:8080", latencyMs: 100, alive: true },
      { proxyUrl: "http://2.2.2.2:8080", latencyMs: 200, alive: true },
    ];
    fx.pools = [proxyListPool];
    fx.settings = { providerStrategies: { "opencode-free-v2": { proxyPoolId: "__proxy_list__", rotateStrategy: "none" } } };
    fx.upstreamDown = true;
    const res = await handleChat(chatRequest());
    expect(res.status).toBe(503);
    expect(fx.attempts).toEqual(["http://1.1.1.1:8080"]);
  });

  it("moves to the next pool only after every address in the pool failed", async () => {
    fx.entries = [
      { proxyUrl: "http://a:8080", latencyMs: 100, alive: true },
      { proxyUrl: "http://b:8080", latencyMs: 200, alive: true },
      { proxyUrl: "http://dead:8080", latencyMs: 10, alive: false },
    ];
    fx.pools = [
      proxyListPool,
      { id: "http1", name: "HTTP", proxyUrl: "http://127.0.0.1:2", type: "http", isActive: true },
    ];
    fx.settings = { providerStrategies: { "opencode-free-v2": { rotateStrategy: "round-robin" } } };
    fx.succeedOn = "http1";
    const res = await handleChat(chatRequest());
    expect(res.status).toBe(200);
    // direct first (round), then the whole proxy list in latency order, then the next pool
    expect(fx.attempts).toEqual(["direct", "http://a:8080", "http://b:8080", "http1"]);
  });

  it("orders Clash nodes by latency and skips dead ones", async () => {
    fx.pools = [{
      id: "clash1", name: "Clash", type: "clash", proxyUrl: "https://sub.example/x",
      isActive: true,
      nodes: [
        { name: "slow", delay: 900, alive: true },
        { name: "dead", delay: 10, alive: false },
        { name: "fast", delay: 120, alive: true },
        { name: "mid", delay: 400, alive: true },
      ],
    }];
    fx.settings = { providerStrategies: { "opencode-free-v2": { proxyPoolId: "clash1", rotateStrategy: "none" } } };
    fx.succeedOn = "mid";
    const res = await handleChat(chatRequest());
    expect(res.status).toBe(200);
    expect(fx.attempts).toEqual(["fast", "mid"]);
    expect(fx.attempts).not.toContain("dead");
  });

  it("walks Clash nodes via selector on 429", async () => {
    fx.pools = [{
      id: "clash1", name: "Clash", type: "clash", proxyUrl: "https://sub.example/x",
      isActive: true,
      nodes: [
        { name: "fast", delay: 100, alive: true },
        { name: "mid", delay: 200, alive: true },
        { name: "slow", delay: 300, alive: true },
      ],
    }];
    fx.settings = { providerStrategies: { "opencode-free-v2": { proxyPoolId: "clash1", rotateStrategy: "none" } } };
    fx.succeedOn = "mid";
    const res = await handleChat(chatRequest());
    expect(res.status).toBe(200);
    expect(new Set(fx.selectedClash)).toEqual(new Set(["fast", "mid"]));
    expect(fx.attempts).toEqual(["fast", "mid"]);
  });
});
