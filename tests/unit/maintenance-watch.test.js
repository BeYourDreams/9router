import { describe, expect, it, vi } from "vitest";

// The scheduler reaches the database and the combo store; stub both so the
// baseline / pinning rules run on their own.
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

const { applyNewProviderModels, pinNewModelToCombos } = await import("@/lib/maintenanceScheduler.js");

describe("provider watch: first sight", () => {
  it("treats all live models as new when provider was never seen (a52d10ba)", async () => {
    state.custom = []; state.enabled = []; state.updated = [];
    state.combos = [{ id: "c1", name: "combo", models: ["cl/existing"] }];
    const result = await applyNewProviderModels({ providerId: "cline", liveIds: ["a", "b", "c"], lastSeen: {}, combos: state.combos });
    expect(result.added).toEqual(["a", "b", "c"]);
    // custom models registered + enabled
    expect(state.custom.map(m=>m.id)).toEqual(["a","b","c"]);
    expect(state.enabled[0]).toEqual({ alias: "cl", ids: ["a","b","c"] });
  });
});

describe("provider watch: pinning multiple new models", () => {
  it("appends every new model to the bottom of every combo and writes each combo once", async () => {
    state.custom = [{ providerAlias: "cl", id: "seen" }]; state.enabled = []; state.updated = [];
    state.combos = [{ id: "c1", name: "combo", models: ["cl/seen", "openai/gpt-5"] }];
    const result = await applyNewProviderModels({
      providerId: "cline",
      liveIds: ["seen", "fresh-1", "fresh-2"],
      lastSeen: { cline: ["seen"] },
      combos: state.combos,
    });
    expect(result.added).toEqual(["fresh-1", "fresh-2"]);
    expect(state.updated).toHaveLength(1);
    expect(state.updated[0].models).toEqual(["cl/seen", "openai/gpt-5", "cl/fresh-1", "cl/fresh-2"]);
  });

  it("appends to combos of every provider, including ones that do not route that provider yet", () => {
    const combos = [{ id: "c1", name: "other", models: ["openai/gpt-5"] }];
    expect(pinNewModelToCombos(combos, "cl", "fresh")).toEqual([
      { id: "c1", name: "other", models: ["openai/gpt-5", "cl/fresh"] },
    ]);
  });
});

describe("provider watch: vanished free models", () => {
  it("auto-disables dead free ids and removes them from combos (ocfv2)", async () => {
    state.custom = []; state.enabled = []; state.disabled = []; state.updated = [];
    state.combos = [{ id: "c1", name: "combo", models: ["ocfv2/iceman-free", "ocfv2/beam-free", "openai/gpt-5"] }];
    const result = await applyNewProviderModels({
      providerId: "opencode-free-v2",
      liveIds: ["iceman-free", "fresh-free"],
      lastSeen: { "opencode-free-v2": ["iceman-free", "beam-free"] },
      combos: state.combos,
    });
    expect(result.removed).toEqual(["beam-free"]);
    expect(result.added).toEqual(["fresh-free"]);
    expect(state.disabled).toEqual([{ alias: "ocfv2", ids: ["beam-free"] }]);
    expect(state.updated).toHaveLength(1);
    expect(state.updated[0].models).toContain("ocfv2/fresh-free");
    expect(state.updated[0].models).not.toContain("ocfv2/beam-free");
    expect(state.updated[0].models).toContain("ocfv2/iceman-free");
    expect(state.updated[0].models).toContain("openai/gpt-5");
  });
});

