import { describe, expect, it } from "vitest";
import { applyEnabledModelRows } from "@/shared/utils/selectableModels.js";

const cl = (id) => ({ id, name: id, value: `cl/${id}` });
const ocfv2 = (id) => ({ id, name: id, value: `ocfv2/${id}` });

describe("combo picker lists only enabled models", () => {
  it("drops Cline rows the user never imported", () => {
    const groups = {
      cline: {
        alias: "cl",
        models: [cl("anthropic/claude-opus-4.7"), cl("openai/gpt-6.3-astra"), cl("~google/gemini-latest")],
      },
    };
    applyEnabledModelRows(groups, {
      customModels: [{ providerAlias: "cl", id: "anthropic/claude-opus-4.7" }],
    });
    expect(groups.cline.models.map((m) => m.value)).toEqual(["cl/anthropic/claude-opus-4.7"]);
  });

  it("keeps the registry seed and in-use OpenCode Free v2 seats, drops the rest of the live catalog", () => {
    const groups = {
      "opencode-free-v2": {
        alias: "ocfv2",
        models: [ocfv2("crouton-alpha-free"), ocfv2("beam-free"), ocfv2("hy4-flash-free")],
      },
    };
    applyEnabledModelRows(groups, {
      addedModelValues: ["ocfv2/iceman-free", "ocfv2/some-live-only-free"],
    });
    const values = groups["opencode-free-v2"].models.map((m) => m.value);
    // The provider page lists these as available, so the picker must too.
    expect(values).toContain("ocfv2/crouton-alpha-free");
    expect(values).toContain("ocfv2/beam-free");
    expect(values).toContain("ocfv2/iceman-free");
    // Rotating live ids stay out until the user imports them on the provider page...
    expect(values).not.toContain("ocfv2/hy4-flash-free");
    // ...except the ones already in use, which must stay listable.
    expect(values).toContain("ocfv2/some-live-only-free");
  });
  it("re-lists a routed value on any provider, without duplicating or inventing groups", () => {
    const groups = {
      openai: { alias: "openai", models: [{ id: "gpt-5", value: "openai/gpt-5" }] },
      cline: { alias: "cl", models: [cl("imported")] },
    };
    applyEnabledModelRows(groups, {
      customModels: [{ providerAlias: "cl", id: "imported" }],
      addedModelValues: ["openai/gpt-5", "cl/imported", "cl/live-only", "bare-combo", "cl/*", "ghost/model"],
    });
    expect(groups.openai.models.map((m) => m.value)).toEqual(["openai/gpt-5"]);
    expect(groups.cline.models.map((m) => m.value)).toEqual(["cl/imported", "cl/live-only"]);
    expect(groups.ghost).toBeUndefined();
  });

  it("drops a forced group that has neither enabled nor used models", () => {
    const groups = { cline: { alias: "cl", models: [cl("never-imported")] } };
    applyEnabledModelRows(groups, {});
    expect(groups).toEqual({});
  });
});
