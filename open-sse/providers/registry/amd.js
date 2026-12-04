// AMD Radeon developer gateway — free-tier OpenAI-compatible endpoint.
// Migrated from the custom "amd" OpenAI-compatible node (baseUrl below); the
// provider id/alias stay `amd` so existing "<combo>/amd/<model>" ids keep working.
const AMD_BASE = "https://developer.amd.com.cn/radeon/api/v1";

export default {
  id: "amd",
  priority: 259,
  alias: "amd",
  uiAlias: "amd",
  hasFree: true,
  display: {
    name: "AMD Radeon",
    icon: "cloud",
    color: "#ED1C24",
    textIcon: "AMD",
    website: "https://developer.amd.com.cn/radeon",
    notice: {
      signupUrl: "https://developer.amd.com.cn/radeon",
      text: "Free AMD Radeon developer gateway. Use the rc-... key issued by the AMD developer portal; it is a Bearer token. Model capacity is per model — a 429 naming one model usually clears in a few seconds.",
    },
  },
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: `${AMD_BASE}/chat/completions`,
    format: "openai",
    validateUrl: `${AMD_BASE}/models`,
    modelsFetcher: { url: `${AMD_BASE}/models`, type: "openai" },
    retry: { 429: { attempts: 2, delayMs: 6000 } },
    // Upstream streams reasoning as `reasoning`; agents expect reasoning_content.
    quirks: { reasoningAliasFields: true },
  },
  serviceKinds: ["llm"],
  // Seed set from the live /models catalogue; modelsFetcher refreshes it.
  models: [
    { id: "DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash", contextLength: 1048576, isReasoning: true, isVL: true },
    { id: "DeepSeek-V4-Flash", name: "DeepSeek V4 Flash", contextLength: 1048576, isReasoning: true },
    { id: "Gemma-4-31B-IT", name: "Gemma 4 31B IT", contextLength: 262144, isReasoning: true, isVL: true },
    { id: "GLM-5.3-Flash", name: "GLM 5.3 Flash", contextLength: 262144, isReasoning: true, isVL: true },
    { id: "Hy4-flash", name: "Hy4 Flash", contextLength: 1048320, isReasoning: true, isVL: true },
    { id: "Inkling-2-Mini", name: "Inkling 2 Mini", contextLength: 131072, isReasoning: true, isVL: true },
    { id: "MiMo-V2.6-Flash", name: "MiMo V2.6 Flash", contextLength: 1048576, isReasoning: true, isVL: true },
    { id: "MiniCPM5-2B", name: "MiniCPM 5 2B", contextLength: 131072, isReasoning: true },
    { id: "MiniCPM-V-4.7-1B", name: "MiniCPM V 4.7 1B", contextLength: 200000, isReasoning: true, isVL: true },
    { id: "MiniCPM-V-4.7-35B-A3B", name: "MiniCPM V 4.7 35B A3B", contextLength: 262144, isReasoning: true, isVL: true },
    { id: "Qwen3.8-27B", name: "Qwen 3.8 27B", contextLength: 262144, isReasoning: true, isVL: true },
    { id: "Qwen3.8-Flash-Next", name: "Qwen 3.8 Flash Next", contextLength: 262144, isReasoning: true },
    { id: "Qwen4-35B-A3B", name: "Qwen 4 35B A3B", contextLength: 1048576, isReasoning: true, isVL: true },
    { id: "Clef", name: "Clef (router)" },
    { id: "d3", name: "d3 (router)" },
    { id: "d3-flash", name: "d3-flash (router)" },
  ],
  passthroughModels: true,
  features: {
    usage: true,
    usageApikey: true,
  },
};
