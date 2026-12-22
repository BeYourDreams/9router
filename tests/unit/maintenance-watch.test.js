import { describe, expect, it, vi } from "vitest";

// The scheduler reaches the database and the combo store; stub both so the
// baseline / pinning rules run on their own.
const state = { custom: [], enabled: [], combos: [], updated: [] };
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({}),
  updateSettings: async () => ({}),
  getCombos: async () => state.combos,
  updateCombo: async (id, data) => { state.updated.push({ id, ...data }); },
  getCustomModels: async () => state.custom,
  addCustomModel: async (m) => { state.custom.push(m); },
  enableModels: async (alias, ids) => { state.enabled.push({ alias, ids }); },
  getProviderConnections: async () => [],
}));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: () => {} }));

const { applyNewProviderModels, pinNewModelToCombos } = await import("@/lib/maintenanceScheduler.js");

describe("provider watch: first sight is a baseline", () => {
  it("imports nothing and pins nothing when the provider was never seen", async () => {
    state.custom = []; state.enabled = []; state.updated = [];
    state.combos = [{ id: "c1", name: "combo", models: ["cl/existing"] }];
    const result = await applyNewProviderModels({ providerId: "cline", liveIds: ["a", "b", "c"], lastSeen: {}, combos: state.combos });
    expect(result.baseline).toBe(true);
    expect(result.added).toEqual([]);
    expect(state.custom).toEqual([]);
    expect(state.updated).toEqual([]);
  });
});

describe("provider watch: pinning multiple new models", () => {
  it("seats every new model at the top and writes each combo once", async () => {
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
    expect(state.updated[0].models.slice(0, 2)).toEqual(["cl/fresh-2", "cl/fresh-1"]);
    expect(state.updated[0].models).toContain("cl/seen");
    expect(state.updated[0].models).toContain("openai/gpt-5");
  });

  it("leaves combos of other providers alone", () => {
    const combos = [{ id: "c1", name: "other", models: ["openai/gpt-5"] }];
    expect(pinNewModelToCombos(combos, "cl", "fresh")).toEqual([]);
  });
});

