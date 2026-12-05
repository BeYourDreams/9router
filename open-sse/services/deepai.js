/**
 * DeepAI Code upstream — free-tier lane protocol.
 *
 * Ported from https://github.com/REALOIYO/dsh-deepai-connector (MIT, its own
 * recon of the DeepAI Code desktop client 0.3.52). The upstream speaks plain
 * OpenAI Chat Completions, so what is reproduced here is not the protocol body
 * but the *client shape* the upstream uses to decide whether a request came
 * from a real desktop client: `Api-Key` auth, the lane version, a per-process
 * instance id, a machine fingerprint, the undici header set, and the
 * `/theos` check-in (nonce pull + ack) that grants the daily free Theos.
 *
 * Two facts drive the design:
 *   - free Theos is granted per `X-DeepAI-Code-Machine` once a day and the
 *     network pool is shared per egress IP, so a wrong exit does not help;
 *   - a missing/late check-in is NOT an error — the request still returns 200,
 *     it may just land on the shadow backend. Everything here fails open.
 */
import { createHash, randomBytes } from "node:crypto";
// Namespace import on purpose: node-machine-id ships CJS and Node does not
// surface its named exports, so a named import throws under plain node (only a
// bundler's interop makes it work) — and the registry imports this module.
import * as nodeMachineId from "node-machine-id";

const machineIdSync = nodeMachineId.machineIdSync || nodeMachineId.default?.machineIdSync;

/**
 * proxyFetch is loaded on first use rather than at import time: importing it
 * patches globalThis.fetch, and this module rides into every graph through the
 * provider registry. A static import would clobber the fetch stub of any test
 * that imports a route lazily (src/app/api/models/test).
 */
async function upstreamFetch(url, options, proxyOptions) {
  const { proxyAwareFetch } = await import("../utils/proxyFetch.js");
  return proxyAwareFetch(url, options, proxyOptions);
}

export const DEEPAI_ORIGIN = "https://api.deepai.org";
const BASE = "/deepai_code";

export const DEEPAI_MODELS_URL = `${DEEPAI_ORIGIN}${BASE}/models`;
export const DEEPAI_CHAT_URL = `${DEEPAI_ORIGIN}${BASE}/chat/completions`;
export const DEEPAI_THEOS_URL = `${DEEPAI_ORIGIN}${BASE}/theos`;
// The sign-in / exchange URLs live in src/lib/oauth/constants/oauth.js: the
// dashboard bundles the OAuth constants, this module needs node:crypto.

/** Lane version (`X-DeepAI-Code-Theos`). Older/newer values get a flat 426. */
export const DEEPAI_LANE_VERSION = "8";
/** Self-reported client version, only in the `/theos` beacon. */
export const DEEPAI_APP_VERSION = "0.3.52";
/** Guess this far above the compiled lane: upstream often bumps before shipping. */
const LANE_GUESS_AHEAD = 6;

/**
 * Header set the desktop client (undici) sends. Do not "complete" this with
 * sec-ch-ua / a browser UA — that is exactly what pushes a request onto the
 * shadow backend.
 */
export const DEEPAI_DESKTOP_HEADERS = Object.freeze({
  "User-Agent": "node",
  Accept: "*/*",
  "Accept-Language": "*",
  "Sec-Fetch-Mode": "cors",
});

const CHECK_IN_MIN_INTERVAL_MS = 30_000;
const CHECK_IN_TIMEOUT_MS = 10_000;
/** After `check_in_refused` the daily restart budget is gone; stop poking it. */
const CHECK_IN_REFUSED_LOCK_MS = 6 * 60 * 60 * 1000;
const LANE_PROBE_COOLDOWN_MS = 60_000;

/** Session-affinity token charset (upstream scheduling hint). */
const AFFINITY_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

// Process-level identity, minted once like the desktop client does.
const INSTANCE = randomBytes(16).toString("hex");
const startedAt = Date.now();
/** Lane currently believed to work; rewritten by probeLane() on a 426. */
let lane = DEEPAI_LANE_VERSION;
let machineCache = null;

function rawMachineId() {
  const override = (process.env.DEEPAI_MACHINE_ID || "").trim();
  if (override) return override;
  try {
    return typeof machineIdSync === "function" ? String(machineIdSync({ original: true }) || "").trim() : "";
  } catch {
    return "";
  }
}

/**
 * `sha256(raw machine uuid lowercased)` — upstream hands out one daily free
 * Theos per this value, so it must be stable per machine. Empty means "do not
 * send the header at all" (an empty value is answered `machine_required`).
 * `DEEPAI_MACHINE_ID` overrides with the RAW id, same as the connector.
 */
export function getDeepAIMachineId() {
  if (machineCache === null) {
    const raw = rawMachineId().toLowerCase();
    machineCache = raw ? createHash("sha256").update(raw, "utf8").digest("hex") : "";
  }
  return machineCache;
}

export function getDeepAILane() {
  return lane;
}

/** Lane probe order: compiled lane first, then upward, then older lanes. */
export function laneCandidates(base = Number.parseInt(DEEPAI_LANE_VERSION, 10)) {
  if (!Number.isFinite(base)) return [String(base)];
  const out = [];
  for (let l = base; l <= base + LANE_GUESS_AHEAD; l += 1) out.push(String(l));
  for (let l = base - 1; l >= 2; l -= 1) out.push(String(l));
  return out;
}

/**
 * Per-process client identity headers. Kept separate from buildDeepAIHeaders
 * because a router builds its own base headers (auth, content type) and only
 * needs to overlay these — and the lane can change under a long-lived process.
 */
export function identityHeaders() {
  const headers = { "X-DeepAI-Code-Theos": lane, "X-DeepAI-Code-Instance": INSTANCE };
  const machine = getDeepAIMachineId();
  if (machine) headers["X-DeepAI-Code-Machine"] = machine;
  return headers;
}

/** Common DeepAI headers for any request (auth + client identity). */
export function buildDeepAIHeaders({ apiKey = "", checkIn = "", beacon = "" } = {}) {
  const headers = {
    ...DEEPAI_DESKTOP_HEADERS,
    "Content-Type": "application/json",
    ...identityHeaders(),
  };
  if (apiKey) headers["Api-Key"] = apiKey;
  if (checkIn) headers["X-DeepAI-Code-Check-In"] = checkIn;
  if (beacon) headers["X-DeepAI-Code-Beacon"] = beacon;
  return headers;
}

/** A nonce only counts as a challenge when it is 32 lowercase hex chars. */
export function isValidCheckIn(value) {
  if (!value || !Number.isFinite(value.seconds) || value.seconds <= 0) return false;
  return /^[0-9a-f]{32}$/.test(value.nonce || "");
}

const checkIns = new Map();
function checkInState(apiKey) {
  let state = checkIns.get(apiKey);
  if (!state) {
    state = { challenge: undefined, notedAt: 0, attemptedAt: 0, ackedNonce: "", refusedUntil: 0, lastRelay: 0 };
    checkIns.set(apiKey, state);
  }
  return state;
}

/** Called before every inference; feeds the beacon's `pi` flag. */
export function markRelay(apiKey) {
  if (apiKey) checkInState(apiKey).lastRelay = Date.now();
}

/** Upstream hands a fresh challenge on success AND on a 403 refusal. */
function captureChallenge(state, body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }
  const raw = parsed?.check_in;
  if (!raw || typeof raw !== "object") return;
  const candidate = { nonce: String(raw.nonce || "").trim(), seconds: typeof raw.seconds === "number" ? raw.seconds : 0 };
  if (isValidCheckIn(candidate)) {
    state.challenge = candidate;
    state.notedAt = Date.now();
  }
}

/**
 * GET /theos — acks the pending check-in nonce in the same call that pulls the
 * next one (the ack is what upstream counts as "signed in").
 */
export async function fetchTheos({ apiKey, proxyOptions = null, signal } = {}) {
  const state = checkInState(apiKey || "");
  const ttl = state.challenge?.seconds > 0 ? state.challenge.seconds : 600;
  const relayed = state.lastRelay > 0 && Date.now() - state.lastRelay < ttl * 1000;
  const sentNonce = state.challenge?.nonce || "";
  const headers = buildDeepAIHeaders({
    apiKey,
    checkIn: sentNonce,
    beacon: `v=${DEEPAI_APP_VERSION};up=${Math.max(0, Math.floor((Date.now() - startedAt) / 1000))};pi=${relayed ? 1 : 0}`,
  });

  const response = await upstreamFetch(DEEPAI_THEOS_URL, {
    method: "GET",
    headers,
    redirect: "manual",
    ...(signal ? { signal } : {}),
  }, proxyOptions);
  const body = await response.text().catch(() => "");
  if (sentNonce) state.ackedNonce = sentNonce;
  state.attemptedAt = Date.now();
  captureChallenge(state, body);

  let payload = {};
  try {
    payload = JSON.parse(body) || {};
  } catch { /* non-JSON: no challenge, no allowance */ }
  if (!response.ok) {
    if (String(payload?.error?.code || payload?.code) === "check_in_refused") {
      state.refusedUntil = Date.now() + CHECK_IN_REFUSED_LOCK_MS;
    }
    throw new Error(`deepai theos HTTP ${response.status}`);
  }
  // ponytail: /theos also carries balance + refresh_at (the daily free-Theos
  // allowance); surface them from here when something displays the quota.
  return { checkIn: state.challenge };
}

/**
 * Make sure the key is checked in before an inference request goes out.
 * Throttled, time-boxed, and fail-open: a failed check-in only costs the
 * "real backend" lottery, it must never fail the user's request.
 */
export async function ensureCheckIn({ apiKey, proxyOptions = null, signal } = {}) {
  if (!apiKey) return;
  const state = checkInState(apiKey);
  const now = Date.now();
  if (state.refusedUntil > now) return;
  const hasChallenge = isValidCheckIn(state.challenge);
  const needAck = hasChallenge && state.challenge.nonce !== state.ackedNonce;
  if (hasChallenge && !needAck && now - state.notedAt < (state.challenge.seconds * 1000) / 2) return;
  if (state.attemptedAt > 0 && now - state.attemptedAt < CHECK_IN_MIN_INTERVAL_MS) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_IN_TIMEOUT_MS);
  const merged = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    await fetchTheos({ apiKey, proxyOptions, signal: merged });
  } catch {
    // fail open
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe which lane the upstream accepts, using the cheapest authenticated call.
 * 401 counts as "lane accepted, key missing" — probing while logged out must
 * not pin the lane to a stale value. Only 426 advances to the next candidate.
 */
export async function probeLane({ apiKey = "", proxyOptions = null, signal } = {}) {
  const previous = lane;
  for (const candidate of laneCandidates()) {
    lane = candidate;
    try {
      const response = await upstreamFetch(DEEPAI_MODELS_URL, {
        method: "GET",
        headers: buildDeepAIHeaders({ apiKey }),
        redirect: "manual",
        ...(signal ? { signal } : {}),
      }, proxyOptions);
      if (response.ok || response.status === 401) return lane;
      if (response.status !== 426) {
        lane = previous;
        return lane;
      }
    } catch {
      lane = previous;
      return lane;
    }
  }
  lane = previous;
  return lane;
}

let laneCheckedAt = 0;
/** Rate-limited re-probe: a lane bump makes every in-flight request 426 at once. */
export async function revalidateLane(options) {
  const now = Date.now();
  if (laneCheckedAt > 0 && now - laneCheckedAt < LANE_PROBE_COOLDOWN_MS) return lane;
  laneCheckedAt = now;
  return probeLane(options);
}

/** Status codes / bodies worth another attempt, classified from the raw text. */
export function isLaneRejected(status, body = "") {
  return status === 426 || /lane_version_unsupported/i.test(body);
}

/**
 * The only 400 worth correcting: the body is not shaped like a desktop one.
 * Upstream uses two wordings (the newer one since 2026-11-13) — both count.
 */
export function isBodyRejected(status, body = "") {
  return status === 400
    && (/not one deepai code sends/i.test(body) || /cannot be accepted/i.test(body));
}

/** Fields the desktop client sends; the rest are caller knobs worth keeping. */
const DESKTOP_CHAT_KEYS = new Set([
  "model", "messages", "tools", "tool_choice", "parallel_tool_calls",
  "max_tokens", "max_completion_tokens", "temperature", "top_p", "stop",
  "stream", "stream_options", "store", "seed", "service_tier",
  "reasoning_effort", "prompt_cache_key",
]);
const FALLBACK_SYSTEM = "You are a helpful AI assistant. Answer the user's request directly.";

/**
 * Collapse a request body to the desktop whitelist and make sure a system
 * message leads it. Used as the retry after a shape-rejecting 400.
 */
export function strictChatBody(body) {
  if (!Array.isArray(body?.messages) || body.messages.length === 0) return null;
  const strict = {};
  for (const [key, value] of Object.entries(body)) {
    if (DESKTOP_CHAT_KEYS.has(key)) strict[key] = value;
  }
  const messages = body.messages;
  if (!messages.some((m) => m && (m.role === "system" || m.role === "developer"))) {
    strict.messages = [{ role: "system", content: FALLBACK_SYSTEM }, ...messages];
  }
  return strict;
}

/** Scheduling stickiness comes from the caller's prompt_cache_key, if valid. */
export function affinityOf(body) {
  const raw = typeof body?.prompt_cache_key === "string" ? body.prompt_cache_key.trim() : "";
  return AFFINITY_PATTERN.test(raw) ? raw : "";
}

/** Per-request check-in/beacon headers for chat calls (ack is also sent on /theos). */
export function getDeepAIRequestMeta(apiKey) {
  const state = checkIns.get(apiKey || "");
  const checkIn = isValidCheckIn(state?.challenge) ? state.challenge.nonce : "";
  const ttl = state?.challenge?.seconds > 0 ? state.challenge.seconds : 600;
  const relayed = state?.lastRelay > 0 && Date.now() - state.lastRelay < ttl * 1000;
  const beacon = `v=${DEEPAI_APP_VERSION};up=${Math.max(0, Math.floor((Date.now() - startedAt) / 1000))};pi=${relayed ? 1 : 0}`;
  return { checkIn, beacon };
}

const asPositiveInt = (value) => (Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined);

/**
 * Normalize the upstream catalogue. `theosPerRequest === "0"` marks a free
 * model; `api: "openai-responses"` entries need a different endpoint and are
 * left out (see registry/deepai.js).
 */
export function normalizeDeepAIModels(payload) {
  const list = Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.models) ? payload.models
      : Array.isArray(payload) ? payload : [];
  return list
    .filter((model) => model && typeof model === "object" && typeof model.id === "string" && model.id)
    .filter((model) => model.api !== "openai-responses")
    .map((model) => {
      const contextLength = asPositiveInt(model.contextWindow);
      const maxOutputTokens = asPositiveInt(model.maxTokens);
      const free = model.theosPerRequest !== undefined ? Number.parseFloat(model.theosPerRequest) === 0 : model.premier !== true;
      return {
        id: model.id.trim(),
        name: model.name || model.id,
        ...(contextLength ? { contextLength } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(model.reasoning === true ? { isReasoning: true } : {}),
        ...(Array.isArray(model.input) && model.input.includes("image") ? { isVL: true } : {}),
        tier: free ? "free" : "paid",
      };
    })
    // Free first: this provider exists for its free lane.
    .sort((a, b) => Number(a.tier !== "free") - Number(b.tier !== "free"));
}

export async function fetchDeepAIModels({ apiKey = "", proxyOptions = null, signal } = {}) {
  const response = await upstreamFetch(DEEPAI_MODELS_URL, {
    method: "GET",
    headers: buildDeepAIHeaders({ apiKey }),
    redirect: "manual",
    ...(signal ? { signal } : {}),
  }, proxyOptions);
  if (!response.ok) throw new Error(`deepai models HTTP ${response.status}`);
  return normalizeDeepAIModels(await response.json());
}

/**
 * Key probe shared by validation and saved-connection tests. `/models` needs
 * the Api-Key (since 2026-11-14) and costs no Theos, so it answers 401 for a
 * bad key without spending quota. A 426 means the lane is stale, not that the
 * key is wrong — the executor re-probes lanes, so do not fail the key for it.
 */
export function createDeepAIKeyProbe(apiKey) {
  return {
    url: DEEPAI_MODELS_URL,
    options: { method: "GET", headers: buildDeepAIHeaders({ apiKey }), redirect: "manual" },
  };
}

export function isDeepAIKeyAccepted(status) {
  return status !== 401 && status !== 403 && status !== 426;
}

export function getDeepAIKeyValidationError(status) {
  if (status === 401 || status === 403) return "Invalid or inactive DeepAI API key";
  return `Unable to verify API key (DeepAI returned ${status})`;
}

export async function probeDeepAIKey(apiKey, proxyOptions = null) {
  const probe = createDeepAIKeyProbe(apiKey);
  const response = await upstreamFetch(probe.url, {
    ...probe.options,
    signal: AbortSignal.timeout(8000),
  }, proxyOptions);
  await response.body?.cancel?.().catch?.(() => {});
  return isDeepAIKeyAccepted(response.status);
}
