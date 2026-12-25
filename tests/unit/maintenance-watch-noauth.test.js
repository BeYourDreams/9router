import { describe, expect, it, vi } from "vitest";

// No-auth free providers (opencode / opencode-free-v2) have no connection row,
// yet the maintenance watch must still be able to poll their catalogue.
const state = { settings: {}, written: [] };

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => state.settings,
  updateSettings: async (patch) => { state.written.push(patch); state.settings = { ...state.settings, ...patch }; },
  getCombos: async () => [],
  updateCombo: async () => {},
  getCustomModels: async () => [],
  addCustomModel: async () => {},
  enableModels: async () => {},
  disableModels: async () => {},
  getProviderConnections: async () => [],
}));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: () => {} }));
vi.mock("@/app/api/providers/suggested-models/route.js", () => ({
  GET: async (request) => {
    const type = new URL(request.url).searchParams.get("type");
    return Response.json({ data: type === "opencode-free-v2" ? [{ id: "iceman-free" }, { id: "beam-free" }] : [] });
  },
}));

const { runWatchProviders } = await import("@/lib/maintenanceScheduler.js");

describe("provider watch: no-auth free providers", () => {
  it("records models from public catalogue without a connection row (first sight)", async () => {
    state.written = [];
    state.settings = {
      maintenanceSchedule: {
        watchProviders: { enabled: true, intervalHours: 6, connections: { "opencode-free-v2": true } },
      },
    };
    expect(await runWatchProviders(state.settings, Date.now())).toBe(true);
    const written = state.written.at(-1).maintenanceSchedule.watchProviders;
    expect(written.lastSeen["opencode-free-v2"]).toEqual(["iceman-free", "beam-free"]);
  });
});
