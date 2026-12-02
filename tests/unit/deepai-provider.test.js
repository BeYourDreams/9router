/**
 * DeepAI Code free-tier provider — protocol port self-checks.
 *
 * Everything asserted here is behaviour the upstream actually gates on (see
 * open-sse/services/deepai.js header notes): the Api-Key/lane/instance shape,
 * the /theos check-in state machine, the two recoverable failures (426 lane,
 * 400 body shape), and the catalogue rules.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { PROVIDERS } from "open-sse/config/providers.js";
import { getExecutor } from "open-sse/executors/index.js";
import { DeepAIExecutor } from "open-sse/executors/deepai.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import {
  DEEPAI_CHAT_URL,
  DEEPAI_LANE_VERSION,
  DEEPAI_MODELS_URL,
  DEEPAI_THEOS_URL,
  createDeepAIKeyProbe,
  ensureCheckIn,
  identityHeaders,
  isBodyRejected,
  isDeepAIKeyAccepted,
  isValidCheckIn,
  laneCandidates,
  normalizeDeepAIModels,
  strictChatBody,
} from "open-sse/services/deepai.js";
import deepaiOAuth from "@/lib/oauth/providers/deepai.js";

const NONCE = "a".repeat(31) + "0";
const jsonResponse = (status, payload) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  async text() { return JSON.stringify(payload); },
  async json() { return payload; },
  body: { cancel: () => Promise.resolve() },
});
const callUrl = (call) => String(call[0]);

describe("DeepAI registry entry", () => {
  it("authenticates with Api-Key against the desktop lane endpoint", () => {
    const transport = PROVIDERS.deepai;
    expect(transport.baseUrl).toBe(DEEPAI_CHAT_URL);
    // The registry duplicates these URLs (it cannot import the node-only
    // service), so this is the drift guard.
    expect(transport.validateUrl).toBe(DEEPAI_MODELS_URL);
    expect(transport.format).toBe("openai");
    expect(transport.auth).toMatchObject({ header: "Api-Key", scheme: "raw" });
    expect(transport.headers["User-Agent"]).toBe("node");
    expect(transport.headers["Sec-Fetch-Mode"]).toBe("cors");
  });

  it("ships the upstream context window (320000), not the advertised 1M", () => {
    const caps = getCapabilitiesForModel("deepai", "glm-5.3-flash");
    expect(caps.contextWindow).toBe(320000);
    expect(caps.reasoning).toBe(true);
    expect(caps.vision).toBe(true);
    expect(getThinkingLevels("deepai", "glm-5.3-flash")).toEqual(["none", "low", "medium", "high"]);
  });

  it("is routed to a specialized executor", () => {
    expect(getExecutor("deepai")).toBeInstanceOf(DeepAIExecutor);
  });
});

describe("DeepAI client identity", () => {
  it("sends lane + instance and a machine fingerprint only when one exists", () => {
    const headers = identityHeaders();
    expect(headers["X-DeepAI-Code-Theos"]).toBe(DEEPAI_LANE_VERSION);
    expect(headers["X-DeepAI-Code-Instance"]).toMatch(/^[0-9a-f]{32}$/);
    expect(headers["X-DeepAI-Code-Machine"] === undefined || /^[0-9a-f]{64}$/.test(headers["X-DeepAI-Code-Machine"])).toBe(true);
  });

  it("probes the compiled lane first, then upward, then older lanes", () => {
    const candidates = laneCandidates(8);
    expect(candidates.slice(0, 3)).toEqual(["8", "9", "10"]);
    expect(candidates[candidates.length - 1]).toBe("2");
    expect(candidates).not.toContain("1");
  });

  it("accepts only a 32-hex nonce with a positive TTL", () => {
    expect(isValidCheckIn({ nonce: NONCE, seconds: 600 })).toBe(true);
    expect(isValidCheckIn({ nonce: NONCE.toUpperCase(), seconds: 600 })).toBe(false);
    expect(isValidCheckIn({ nonce: "short", seconds: 600 })).toBe(false);
    expect(isValidCheckIn({ nonce: NONCE, seconds: 0 })).toBe(false);
  });
});

describe("DeepAI recoverable failures", () => {
  it("recognises both body-rejection wordings", () => {
    expect(isBodyRejected(400, '{"error":{"message":"This request is not one DeepAI Code sends."}}')).toBe(true);
    expect(isBodyRejected(400, '{"error":{"message":"This request cannot be accepted."}}')).toBe(true);
    expect(isBodyRejected(400, "context length exceeded")).toBe(false);
    expect(isBodyRejected(403, "This request cannot be accepted.")).toBe(false);
  });

  it("collapses a body to the desktop whitelist and leads with a system message", () => {
    const strict = strictChatBody({
      model: "glm-5.3-flash",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      metadata: { junk: true },
      user: "u",
      store: false,
      max_completion_tokens: 1024,
    });
    expect(Object.keys(strict).sort()).toEqual(["max_completion_tokens", "messages", "model", "store", "stream"]);
    expect(strict.messages[0]).toEqual({ role: "system", content: expect.any(String) });
    expect(strict.messages[1]).toEqual({ role: "user", content: "hi" });
  });

  it("keeps an existing system/developer message untouched", () => {
    const body = { messages: [{ role: "developer", content: "be terse" }, { role: "user", content: "hi" }] };
    expect(strictChatBody(body).messages).toEqual(body.messages);
  });

  it("refuses to reshape an empty conversation", () => {
    expect(strictChatBody({ messages: [] })).toBeNull();
    expect(strictChatBody({})).toBeNull();
  });

  it("probes the key against /models with the Api-Key header", () => {
    const probe = createDeepAIKeyProbe("sk-deepai");
    expect(probe.url).toBe(DEEPAI_MODELS_URL);
    expect(probe.options.headers["Api-Key"]).toBe("sk-deepai");
    expect(probe.options.redirect).toBe("manual");
  });

  it("treats a stale lane as a key-acceptance non-event", () => {
    expect(isDeepAIKeyAccepted(426)).toBe(false);
    expect(isDeepAIKeyAccepted(401)).toBe(false);
    expect(isDeepAIKeyAccepted(200)).toBe(true);
    expect(isDeepAIKeyAccepted(403)).toBe(false);
  });
});

describe("DeepAI catalogue", () => {
  it("maps upstream fields and sorts free models first, dropping /responses-only ones", () => {
    const models = normalizeDeepAIModels({
      data: [
        { id: "gpt-6-luna", name: "GPT-6 Luna", reasoning: true, input: ["text", "image"], contextWindow: 320000, maxTokens: 128000, theosPerRequest: "0" },
        { id: "claude-opus", name: "Claude Opus", api: "openai-responses", theosPerRequest: "12", contextWindow: 200000 },
        { id: "glm-5.3-flash", name: "GLM 5.3 Flash", theosPerRequest: "0", input: ["text"] },
        { id: "premier-model", premier: true, theosPerRequest: "3.5" },
      ],
    });
    expect(models.map((m) => m.id)).toEqual(["gpt-6-luna", "glm-5.3-flash", "premier-model"]);
    expect(models.find((m) => m.id === "gpt-6-luna")).toMatchObject({
      contextLength: 320000, maxOutputTokens: 128000, isReasoning: true, isVL: true, tier: "free",
    });
    expect(models.find((m) => m.id === "premier-model").tier).toBe("paid");
  });
});

describe("DeepAI check-in", () => {
  beforeEach(() => vi.clearAllMocks());

  it("pulls a nonce, acks it on the next attempt, and stays quiet once acked", async () => {
    proxyAwareFetch.mockResolvedValue(jsonResponse(200, { balance: 5, check_in: { nonce: NONCE, seconds: 600 } }));
    const apiKey = `checkin-${Math.random()}`;
    // The reference client throttles attempts to one per 30s and the ack is an
    // attempt, so a burst of requests must cost exactly two /theos calls.
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);

    await ensureCheckIn({ apiKey });
    await ensureCheckIn({ apiKey });
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);

    clock += 31_000;
    await ensureCheckIn({ apiKey });
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);

    clock += 31_000;
    await ensureCheckIn({ apiKey });
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
    const [first, second] = proxyAwareFetch.mock.calls;
    expect(callUrl(first)).toBe(DEEPAI_THEOS_URL);
    expect(first[1].headers["Api-Key"]).toBe(apiKey);
    expect(first[1].headers["X-DeepAI-Code-Check-In"]).toBeUndefined();
    // The second call carries the nonce it was handed, plus the desktop beacon.
    expect(second[1].headers["X-DeepAI-Code-Check-In"]).toBe(NONCE);
    expect(second[1].headers["X-DeepAI-Code-Beacon"]).toMatch(/^v=\d+\.\d+\.\d+;up=\d+;pi=[01]$/);
  });

  it("does not request a key-less lane and never throws on a failed check-in", async () => {
    await ensureCheckIn({ apiKey: "" });
    expect(proxyAwareFetch).not.toHaveBeenCalled();

    proxyAwareFetch.mockRejectedValue(new Error("network down"));
    await expect(ensureCheckIn({ apiKey: `down-${Date.now()}` })).resolves.toBeUndefined();
  });
});

describe("DeepAI executor", () => {
  const executor = new DeepAIExecutor();
  const body = { model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }], stream: true, user: "nope" };
  // Unique keys per case: the check-in throttle is keyed by API key and would
  // otherwise make the /theos call disappear between tests.
  let seq = 0;
  const freshKey = () => `exec-key-${Date.now()}-${seq++}`;
  const ctx = (apiKey) => ({
    model: body.model, body, stream: true, log: { debug: () => {} },
    credentials: { apiKey },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    executor.fetchUpstream = proxyAwareFetch;
  });

  it("sends Api-Key, the identity headers and an undici Accept", () => {
    const headers = executor.buildHeaders({ apiKey: "exec-key" }, true, DEEPAI_CHAT_URL, body.model, body);
    expect(headers["Api-Key"]).toBe("exec-key");
    expect(headers.Authorization).toBeUndefined();
    expect(headers.Accept).toBe("*/*");
    expect(headers["X-DeepAI-Code-Theos"]).toBeTruthy();
    expect(headers["X-Session-Affinity"]).toBeUndefined();
  });

  it("passes a valid prompt_cache_key through as session affinity", () => {
    const headers = executor.buildHeaders({ apiKey: "exec-key" }, true, DEEPAI_CHAT_URL, body.model, { prompt_cache_key: "sess_abc-123" });
    expect(headers["X-Session-Affinity"]).toBe("sess_abc-123");
  });

  it("resends a shape-rejected 400 with the desktop body and no junk fields", async () => {
    // theos (skipped: 404 keeps the check-in fail-open) → 400 → 200
    proxyAwareFetch
      .mockResolvedValueOnce(jsonResponse(404, { error: { message: "gone" } }))
      .mockResolvedValueOnce({
        ...jsonResponse(400, { error: { message: "This request cannot be accepted." } }),
        clone() { return this; },
      })
      .mockResolvedValueOnce(jsonResponse(200, { choices: [] }));

    const result = await executor.execute(ctx(freshKey()));

    expect(result.response.status).toBe(200);
    expect(callUrl(proxyAwareFetch.mock.calls[1])).toBe(DEEPAI_CHAT_URL);
    const resent = JSON.parse(proxyAwareFetch.mock.calls[2][1].body);
    expect(resent.user).toBeUndefined();
    expect(resent.messages[0].role).toBe("system");
    expect(resent.messages[1]).toEqual({ role: "user", content: "hi" });
  });

  it("leaves a non-recoverable error response untouched", async () => {
    const refused = { ...jsonResponse(403, { error: { code: "social_login_required", message: "Google or Apple login required" } }), clone() { return this; } };
    proxyAwareFetch
      .mockResolvedValueOnce(jsonResponse(404, {}))
      .mockResolvedValueOnce(refused);

    const result = await executor.execute(ctx(freshKey()));
    expect(result.response).toBe(refused);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
  });
});

describe("DeepAI browser sign-in", () => {
  it("builds the desktop_auth URL with a 64-hex state and the loopback port", () => {
    const url = new URL(deepaiOAuth.buildAuthUrl(
      { signInUrl: "https://api.deepai.org/deepai_code/desktop_auth/" },
      "http://127.0.0.1:54321/auth-callback",
      "bad-state",
    ));
    expect(url.pathname).toBe("/deepai_code/desktop_auth/");
    expect(url.searchParams.get("port")).toBe("54321");
    expect(url.searchParams.get("state")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("exchanges the callback code for an Api-Key credential", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      async text() { return JSON.stringify({ api_key: "sk-deepai", username: "someone", is_pro: false }); },
    });
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await deepaiOAuth.exchangeToken(
      { exchangeUrl: "https://api.deepai.org/deepai_code/desktop_auth/exchange/" },
      "/auth-callback?code=abc123&state=xyz",
      null, null, "xyz",
    );
    const mapped = deepaiOAuth.mapTokens(tokens);

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ code: "abc123" });
    expect(mapped.apiKey).toBe("sk-deepai");
    expect(mapped.refreshToken).toBeNull();
    expect(mapped.email).toBe("someone@deepai");
    vi.unstubAllGlobals();
  });

  it("surfaces a rejected sign-in instead of storing an empty key", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      async text() { return "Invalid desktop sign-in request."; },
    }));
    await expect(deepaiOAuth.exchangeToken(
      { exchangeUrl: "https://api.deepai.org/deepai_code/desktop_auth/exchange/" },
      "code-abc", null, null, null,
    )).rejects.toThrow(/HTTP 400/);
    vi.unstubAllGlobals();
  });
});
