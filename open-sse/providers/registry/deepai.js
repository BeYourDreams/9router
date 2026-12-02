// DeepAI Code free tier — reverse-engineered from the DeepAI Code desktop
// client (protocol notes: https://github.com/REALOIYO/dsh-deepai-connector).
// Auth is an `Api-Key` obtained either by browser sign-in (desktop_auth flow)
// or pasted from an account; inference runs on /deepai_code/chat/completions.
// Literal URLs, not an import from services/deepai.js: the registry is bundled
// into client components and that service needs node:crypto + node-machine-id.
// Same two strings the service declares; both sides assert them in
// tests/unit/deepai-provider.test.js.
const DEEPAI_CHAT_URL = "https://api.deepai.org/deepai_code/chat/completions";
const DEEPAI_MODELS_URL = "https://api.deepai.org/deepai_code/models";

export default {
  id: "deepai",
  priority: 258,
  alias: "deepai",
  aliases: ["deepai-code", "dai"],
  uiAlias: "dai",
  hasFree: true,
  display: {
    name: "DeepAI Code",
    icon: "cloud",
    color: "#7B61FF",
    textIcon: "DA",
    website: "https://deepai.org",
    notice: {
      signupUrl: "https://deepai.org",
      apiKeyUrl: "https://deepai.org/dashboard",
      text: "Free DeepAI Code lane. Sign-in MUST be Google or Apple — email/password accounts get 403 social_login_required and no retry fixes it. Free Theos is granted once a day per machine fingerprint and the pool is shared per egress IP. No prompt caching upstream.",
    },
  },
  category: "freeTier",
  authType: "oauth",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  transport: {
    baseUrl: DEEPAI_CHAT_URL,
    format: "openai",
    validateUrl: DEEPAI_MODELS_URL,
    // The lane/instance/machine headers are per-process and change at runtime,
    // so DeepAIExecutor adds them; only the static undici shape lives here.
    headers: {
      "User-Agent": "node",
      Accept: "*/*",
      "Accept-Language": "*",
      "Sec-Fetch-Mode": "cors",
    },
    auth: { combined: true, header: "Api-Key", scheme: "raw" },
    // 409 session_busy is upstream load-shedding with a Retry-After attached.
    retry: { 409: { attempts: 2, delayMs: 3000 } },
  },
  serviceKinds: ["llm"],
  // Seed set = the free models upstream ships today (2026-11-26 /models values).
  // The real catalogue is fetched per connection from /deepai_code/models
  // (see src/app/api/providers/[id]/models); context windows are 320000 there,
  // NOT the 1M the marketing page claims.
  models: [
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash", contextLength: 320000, maxOutputTokens: 131072, isReasoning: true, isVL: true },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextLength: 320000, maxOutputTokens: 131072, isReasoning: true, isVL: true },
    { id: "mimo-2.6-flash", name: "MiMo 2.6 Flash", contextLength: 320000, maxOutputTokens: 131072, isReasoning: true, isVL: true },
    { id: "qwen-3.8-flash", name: "Qwen 3.8 Flash", contextLength: 320000, maxOutputTokens: 128000, isReasoning: true, isVL: true },
    { id: "gpt-6-luna", name: "GPT-6 Luna", contextLength: 320000, maxOutputTokens: 128000, isReasoning: true, isVL: true },
  ],
  // ponytail: only the /chat/completions models are reachable. A few paid
  // catalogue entries carry `api: "openai-responses"` and would need
  // /deepai_code/responses + its own body; normalizeDeepAIModels drops them.
  passthroughModels: true,
  features: {
    usage: true,
    usageApikey: true,
  },
};
