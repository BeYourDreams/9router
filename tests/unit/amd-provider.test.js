/** AMD free-provider migration: the custom `amd` node becomes a first-class
 * freeTier provider without changing the `amd/<model>` ids used by combos. */
import { describe, expect, it } from "vitest";
import { PROVIDERS } from "open-sse/config/providers.js";
import { PROVIDER_MODELS } from "open-sse/providers/index.js";
import { FREE_TIER_PROVIDERS } from "@/shared/constants/providers.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";

describe("AMD free provider", () => {
  it("keeps the custom node's URL and the amd alias", () => {
    expect(PROVIDERS.amd.baseUrl).toBe("https://developer.amd.com.cn/radeon/api/v1/chat/completions");
    expect(PROVIDERS.amd.validateUrl).toBe("https://developer.amd.com.cn/radeon/api/v1/models");
    expect(PROVIDERS.amd.format).toBe("openai");
    expect(FREE_TIER_PROVIDERS.amd).toBeTruthy();
  });

  it("ships the models existing amd/ combos reference", () => {
    const ids = PROVIDER_MODELS.amd.map((m) => m.id);
    for (const id of ["Gemma-4-31B-IT", "Qwen3.8-27B", "Qwen3.8-Flash-Next", "DeepSeek-V4.1-Flash"]) {
      expect(ids).toContain(id);
    }
    expect(getCapabilitiesForModel("amd", "Qwen3.8-27B")).toMatchObject({
      tools: true, vision: true, reasoning: true, contextWindow: 262144,
    });
  });
});
