import crypto from "node:crypto";
import { DEEPAI_CONFIG } from "../constants/oauth.js";

// ───────────────────────────────────────────────────────────────────────────
// DeepAI Code — browser sign-in that yields an inference Api-Key.
//
//   1) Browser opens api.deepai.org/deepai_code/desktop_auth/?state=…&port=…
//      (the desktop client's own RFC 8252 loopback entry point — Google/Apple
//      login only, email+password accounts get 403 social_login_required)
//   2) Upstream redirects to http://127.0.0.1:<port>/auth-callback?code=…&state=…
//   3) POST desktop_auth/exchange {code} → {api_key, username, is_pro}
//
// The key does not expire, so the connection is stored as an api_key and no
// refresh grant is wired.
// ───────────────────────────────────────────────────────────────────────────

const DESKTOP_HEADERS = {
  "Content-Type": "application/json",
  "User-Agent": "node",
  Accept: "*/*",
  "Accept-Language": "*",
  "Sec-Fetch-Mode": "cors",
};

function parseCode(raw, expectedState) {
  const text = String(raw || "").trim();
  const queryStr = text.includes("?") ? text.slice(text.indexOf("?") + 1) : text;
  const params = Object.fromEntries(new URLSearchParams(queryStr));
  if (params.error) throw new Error(`DeepAI auth failed: ${params.error_description || params.error}`);
  const code = String(params.code || "").trim();
  if (!code) throw new Error("DeepAI callback missing code");
  if (expectedState && params.state && params.state !== expectedState) {
    throw new Error("DeepAI callback state mismatch");
  }
  return code;
}

async function exchangeForApiKey(raw, state) {
  const code = raw.includes("?") || raw.includes("code=") ? parseCode(raw, state) : String(raw || "").trim();
  if (!code) throw new Error("Missing DeepAI authorization code");

  const res = await fetch(DEEPAI_CONFIG.exchangeUrl, {
    method: "POST",
    headers: DESKTOP_HEADERS,
    body: JSON.stringify({ code }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`DeepAI exchange HTTP ${res.status}: ${text.slice(0, 200)}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("DeepAI exchange returned non-JSON");
  }
  // Upstream has shipped both spellings across versions.
  const apiKey = String(data.api_key || data.key || "").trim();
  if (!apiKey) throw new Error("DeepAI exchange returned no API key");
  return { apiKey, username: String(data.username || "").trim(), isPro: data.is_pro === true };
}

const deepai = {
  config: DEEPAI_CONFIG,
  flowType: "authorization_code",
  callbackPath: DEEPAI_CONFIG.callbackPath,
  // `state` must be 64 hex chars: upstream answers 400 Invalid desktop sign-in
  // request for shorter values (measured 8 → rejected, 64 → accepted).
  buildAuthUrl: (config, redirectUri, state) => {
    const url = new URL(config.signInUrl);
    url.searchParams.set("state", /^[0-9a-f]{64}$/.test(String(state || "")) ? state : crypto.randomBytes(32).toString("hex"));
    const port = String(new URL(redirectUri).port || "");
    if (port) url.searchParams.set("port", port);
    return url.toString();
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier, state) => exchangeForApiKey(code, state),
  mapTokens: (tokens) => ({
    accessToken: tokens.apiKey,
    refreshToken: null,
    expiresIn: null,
    apiKey: tokens.apiKey,
    email: tokens.username ? `${tokens.username}@deepai` : undefined,
    displayName: tokens.username ? `DeepAI ${tokens.username}${tokens.isPro ? " (Pro)" : ""}` : undefined,
    providerSpecificData: {
      authMethod: "oauth",
      username: tokens.username || null,
      isPro: tokens.isPro,
    },
  }),
};


export default deepai;
