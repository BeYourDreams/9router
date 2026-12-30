import { describe, expect, it, vi } from "vitest";

const state = { custom: [], enabled: [], disabled: [], combos: [], updated: [] };
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({}),
  updateSettings: async () => ({}),
  getCombos: async () => state.combos,
  updateCombo: async (id, data) => { state.updated.push({ id, ...data }); },
  getCustomModels: async () => state.custom,
  addCustomModel: async (m) => { state.custom.push(m); },
  enableModels: async (alias, ids) => { state.enabled.push({ alias, ids }); },
  disableModels: async (alias, ids) => { state.disabled.push({ alias, ids }); },
  getProviderConnections: async () => [],
}));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: () => {} }));

const { applyNewProviderModels } = await import("@/lib/maintenanceScheduler.js");
const { fetchNousFreeModels } = await import("@/lib/modelCatalog/nousFree.js");
const { isFreeModelId } = await import("@/shared/utils/freeModelIds.js");

describe("Nous Research free-only detection", () => {
  it("detects the :free suffix and never treats paid catalog ids as free", () => {
    expect(isFreeModelId("upstage/solar-mini-4-5:free")).toBe(true);
    expect(isFreeModelId("moonshotai/kimi-k3.2-flash")).toBe(false);
    expect(isFreeModelId("cohere/embed-multilingual-v3.0")).toBe(false);
  });

  it("fetches only zero-price text chat models from the live Nous catalogue", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [
        { id: "upstage/solar-mini-4-5:free", pricing: { prompt: "0", completion: "0" }, architecture: { output_modalities: ["text"] } },
        { id: "moonshotai/kimi-k3.2-flash", pricing: { prompt: "0.0000003", completion: "0.0000012" }, architecture: { output_modalities: ["text"] } },
        { id: "vendor/free-embedding", pricing: { prompt: "0", completion: "0" }, architecture: { output_modalities: ["embeddings"] } },
      ],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    try {
      expect(await fetchNousFreeModels()).toEqual([{ id: "upstage/solar-mini-4-5:free", name: "upstage/solar-mini-4-5:free" }]);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("auto-enables new free ids only, and disables vanished free ids", async () => {
    state.custom = []; state.enabled = []; state.disabled = []; state.updated = [];
    state.combos = [{ id: "c1", name: "combo", models: ["nous/old-free:free", "nous/paid-model"] }];
    const result = await applyNewProviderModels({
      providerId: "nous",
      liveIds: ["upstage/solar-mini-4-5:free", "moonshotai/kimi-k3.2-flash", "openai/gpt-5"],
      lastSeen: { nous: ["old-free:free", "moonshotai/kimi-k3.2-flash"] },
      combos: state.combos,
    });
    expect(result.added).toEqual(["upstage/solar-mini-4-5:free"]);
    expect(result.removed).toEqual(["old-free:free"]);
    expect(state.disabled).toEqual([{ alias: "nous", ids: ["old-free:free"] }]);
    expect(state.enabled).toEqual([{ alias: "nous", ids: ["upstage/solar-mini-4-5:free"] }]);
    expect(state.updated[0].models).toEqual(["nous/paid-model", "nous/upstage/solar-mini-4-5:free"]);
  });
});
