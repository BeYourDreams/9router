import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const DEFAULT_MITM_ROUTER_BASE = "http://localhost:20128";
const DEFAULT_HEADROOM_URL = process.env.HEADROOM_URL || "http://localhost:8787";

const PROXY_LIST_URLS_KEY = "proxyListUrls";

const DEFAULT_SETTINGS = {
  cloudEnabled: false,
  tunnelEnabled: false,
  tunnelUrl: "",
  tunnelProvider: "cloudflare",
  tailscaleEnabled: false,
  tailscaleUrl: "",
  stickyRoundRobinLimit: 3,
  providerStrategies: {},
  quotaVisibility: {},
  comboStrategy: "fallback",
  comboStickyRoundRobinLimit: 1,
  comboStrategies: {},
  // Global model-request pacing (全局请求速率限制): queue requests so at most one
  // model request starts every requestPaceSeconds. On by default.
  requestPaceEnabled: true,
  requestPaceSeconds: 3,
  capacityAdapter: {
    vision: { enabled: true, roundRobin: false, models: [] },
    pdf: { enabled: false, roundRobin: false, models: [] },
    audioInput: { enabled: true, roundRobin: false, models: [] },
    videoInput: { enabled: false, roundRobin: false, models: [] },
  },
  requireLogin: true,
  requireApiKey: true,
  tunnelDashboardAccess: true,
  authMode: "password",
  ssoType: "oidc",
  oidcIssuerUrl: "",
  oidcClientId: "",
  oidcClientSecret: "",
  oidcScopes: "openid profile email",
  oidcLoginLabel: "Sign in with OIDC",
  samlEntryPoint: "",
  samlIssuer: "urn:9router:sp",
  samlCert: "",
  samlLoginLabel: "Sign in with SAML SSO",
  samlAttributeEmail: "email",
  samlAttributeName: "name",
  enableObservability: false,
  observabilityMaxRecords: 1000,
  observabilityBatchSize: 20,
  observabilityFlushIntervalMs: 5000,
  observabilityMaxJsonSize: 5,
  // Proxy pool scheduled fetching (hours)
  clashRefreshIntervalHours: 0.5,
  clashTestIntervalHours: 0.5,
  proxyListRefreshIntervalHours: 0.5,
  proxyListEnabled: true,
  proxyListStrictProxy: false,
  proxyMaxLatencyMs: 3000,
  proxyListUrls: [
    "https://cdn.jsdelivr.net/gh/proxyscrape/free-proxy-list@main/proxies/all/data.json",
    "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.json",
  ],
  outboundProxyEnabled: false,
  outboundProxyUrl: "",
  outboundNoProxy: "",
  mitmRouterBaseUrl: DEFAULT_MITM_ROUTER_BASE,
  dnsToolEnabled: {},
  rtkEnabled: true,
  // Opt-in: trims tool *definitions* (descriptions, $schema, examples).
  // Separate from rtkEnabled because it edits what the model is told about a
  // tool, not what a tool returned.
  rtkToolTrim: false,

  headroomUrl: DEFAULT_HEADROOM_URL,
  headroomCompressUserMessages: false,
  headroomTimeoutMs: 3000,
  cavemanEnabled: false,
  cavemanLevel: "full",
  ponytailEnabled: false,
  ponytailLevel: "full",
  customPromptEnabled: false,
  customPrompt: "",
  customPromptConfig: null,
  // REA allow: replace built-in security-policy paragraphs with REA guidance.
  reaAllowEnabled: false,
  pxpipeEnabled: false,
  pxpipeAutoInstall: true,
  pxpipeMinChars: 8000,
  pxpipeTimeoutMs: 15000,
  // Per-provider user header overrides applied at dispatch: { [providerId]: { headers: {..} } }
  providerOverrides: {},
  // GitHub Gist sync
  gistSyncAutoUploadEnabled: false,
  gistSyncAutoDownloadEnabled: false,
  gistSyncToken: "",
  gistSyncId: "",
  gistSyncFilename: "9router-config.json",
  gistSyncIntervalMinutes: 10,
  gistSyncLastUploadAt: "",
  gistSyncLastDownloadAt: "",
  gistSyncLastError: "",
  gistSyncPassword: "",
  // Scheduled maintenance (Settings -> Scheduled Maintenance): periodic combo
  // rotation reset and provider catalogue watch. One blob so both halves save
  // atomically; the scheduler normalizes it (src/lib/maintenanceScheduler.js).
  maintenanceSchedule: {
    resetCombos: { enabled: false, intervalHours: 24, lastRunAt: "" },
    watchProviders: { enabled: false, intervalHours: 6, connections: {}, lastRunAt: "", lastSeen: {} },
  },
};

// Hard ceiling for the observability body cap: every stored row can carry 4
// JSON payloads, so an unbounded value lets a handful of requests pin tens of
// MB each in SQLite and in every Details response. 10 MB per payload is plenty.
const OBSERVABILITY_MAX_JSON_SIZE_KB_LIMIT = 10 * 1024;

/** Clamp observabilityMaxJsonSize (KB) into a sane range; non-numeric → default. */
export function normalizeObservabilityMaxJsonSize(value) {
  const n = Number(value);
  if (value === undefined || value === null || value === "" || !Number.isFinite(n)) {
    return DEFAULT_SETTINGS.observabilityMaxJsonSize;
  }
  return Math.min(Math.max(Math.round(n), 1), OBSERVABILITY_MAX_JSON_SIZE_KB_LIMIT);
}

// Upper bound for the pacing interval: a typo must not park every request for
// hours. Non-numeric → default.
const REQUEST_PACE_SECONDS_LIMIT = 600;

export function normalizeRequestPaceSeconds(value) {
  const n = Number(value);
  if (value === undefined || value === null || value === "" || !Number.isFinite(n)) {
    return DEFAULT_SETTINGS.requestPaceSeconds;
  }
  return Math.min(Math.max(Math.round(n), 1), REQUEST_PACE_SECONDS_LIMIT);
}

async function readRaw() {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM settings WHERE id = 1`);
  return row ? parseJson(row.data, {}) : {};
}

// Merge raw settings with defaults; backward-compat for missing keys
export function mergeWithDefaults(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  // ponytail: compat — legacy single-toggle maps to auto-upload only.
  if (raw && raw.gistSyncEnabled === true && raw.gistSyncAutoUploadEnabled === undefined) {
    merged.gistSyncAutoUploadEnabled = true;
  }
  // Gist sync is one-directional (二选一): both auto flags on would import-then-upload
  // every tick and erase local-only changes. Upload wins on legacy rows.
  if (merged.gistSyncAutoUploadEnabled === true && merged.gistSyncAutoDownloadEnabled === true) {
    merged.gistSyncAutoDownloadEnabled = false;
  }
  for (const [key, defVal] of Object.entries(DEFAULT_SETTINGS)) {
    if (merged[key] === undefined) {
      if (
        key === "outboundProxyEnabled" &&
        typeof merged.outboundProxyUrl === "string" &&
        merged.outboundProxyUrl.trim()
      ) {
        merged[key] = true;
      } else {
        merged[key] = defVal;
      }
    }
  }
  // Legacy installations created before explicit source management keep the
  // built-in defaults only once; once a user clears/removes all sources, an
  // empty array must stay empty (never resurrect the default URLs).
  if (!Array.isArray(merged[PROXY_LIST_URLS_KEY])) {
    merged[PROXY_LIST_URLS_KEY] = DEFAULT_SETTINGS[PROXY_LIST_URLS_KEY];
  }
  if (merged.capacityAdapter && typeof merged.capacityAdapter === "object") {
    for (const capKey of Object.keys(merged.capacityAdapter)) {
      const entry = merged.capacityAdapter[capKey];
      if (Array.isArray(entry?.models)) {
        entry.models = entry.models.map((m) =>
          m === "oc/mimo-v2.5-free" ? "oc/mimo-v2.6-flash-free" : m
        );
      }
    }
  }
  merged.observabilityMaxJsonSize = normalizeObservabilityMaxJsonSize(merged.observabilityMaxJsonSize);
  merged.requestPaceSeconds = normalizeRequestPaceSeconds(merged.requestPaceSeconds);
  const config = merged.customPromptConfig;
  if (!Array.isArray(config?.presets)) {
    merged.customPromptConfig = legacyPromptConfig(merged.customPrompt);
  } else {
    merged.customPrompt = config.presets.find(p => p?.name === config.active)?.system ?? "";
  }
  return merged;
}

function legacyPromptConfig(system) {
  if (typeof system !== "string" || !system) return { active: "", presets: [] };
  const name = "Default";
  return { active: name, presets: [{ name, system, pairs: [] }] };
}

export async function getSettings() {
  const raw = await readRaw();
  return mergeWithDefaults(raw);
}

// Atomic read-merge-write inside transaction (prevents losing concurrent updates).
// `updates` may be a patch object or a function of the current raw settings,
// which lets callers do read-modify-write (e.g. URL list add/remove) atomically.
export async function updateSettings(updates) {
  const db = await getAdapter();
  let next;
  db.transaction(function () {
    const row = db.get(`SELECT data FROM settings WHERE id = 1`);
    const current = row ? parseJson(row.data, {}) : {};
    const patch = typeof updates === "function" ? updates(current) : updates;
    next = { ...current, ...(patch || {}) };
    // Legacy clients edit only the active preset's system text, never its pairs.
    if (typeof patch?.customPrompt === "string" && !patch?.customPromptConfig) {
      const config = current.customPromptConfig;
      const active = config?.presets?.find(p => p.name === config.active);
      if (active) active.system = patch.customPrompt;
      else next.customPromptConfig = legacyPromptConfig(updates.customPrompt);
    }
    if (next.customPromptConfig) delete next.customPrompt;
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
  return mergeWithDefaults(next);
}

export async function isCloudEnabled() {
  const settings = await getSettings();
  return settings.cloudEnabled === true;
}

export async function getCloudUrl() {
  const settings = await getSettings();
  return (
    settings.cloudUrl ||
    process.env.CLOUD_URL ||
    process.env.NEXT_PUBLIC_CLOUD_URL ||
    ""
  );
}

export async function exportSettings() {
  return await readRaw();
}
