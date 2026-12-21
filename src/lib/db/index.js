// Public API barrel — all DB functions
import { getAdapter } from "./driver.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import { getProviderModels, getModelsByProviderId, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { getProviderAlias, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, resolveProviderId } from "@/shared/constants/providers.js";
import { keyAccessFromColumns, keyAccessToColumns, validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";

// The UI keys disabled models by provider alias (or provider id for prefixed
// compatible providers); mirror that here so backup/restore speaks the same key.
function modelStorageKey(providerId) {
  return isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId)
    ? providerId
    : getProviderAlias(providerId);
}

function knownModelIds(key, customModels) {
  // key may be a uiAlias (e.g. "cf"), registry alias, or provider id — resolve so
  // export/import sees the full model list regardless of which form was stored.
  const providerId = resolveProviderId(key);
  const modelKey = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
  const modelKeys = [...new Set([key, modelKey])];
  return [...new Set([
    ...modelKeys.flatMap(k => getProviderModels(k).map(m => m.id)),
    ...getModelsByProviderId(providerId).map(m => m.id),
    ...customModels.filter(m => m.providerAlias === key && (m.kind || m.type || "llm") === "llm").map(m => m.id),
  ])].filter(Boolean);
}

// Settings
export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings,
  normalizeObservabilityMaxJsonSize,
} from "./repos/settingsRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
} from "./repos/proxyPoolsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, getApiKeyByKey, createApiKey, updateApiKey, deleteApiKey, validateApiKey, getApiKeyPeriodUsage,
} from "./repos/apiKeysRepo.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo,
} from "./repos/combosRepo.js";

// Aliases (model + custom + mitm)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel,
  getMitmAlias, setMitmAliasAll,
} from "./repos/aliasRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, getActiveRequests, getActiveProviders,
  saveRequestUsage, getUsageHistory, getUsageStats, getChartData,
  appendRequestLog, getRecentLogs,
} from "./repos/usageRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders,
} from "./repos/requestDetailsRepo.js";

// Export/import full DB
export async function exportDb() {
  const db = await getAdapter();
  const { exportSettings } = await import("./repos/settingsRepo.js");

  const out = {
    settings: await exportSettings(),
    providerConnections: db.all(`SELECT * FROM providerConnections`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    providerNodes: db.all(`SELECT * FROM providerNodes`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    proxyPools: db.all(`SELECT * FROM proxyPools`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    apiKeys: db.all(`SELECT * FROM apiKeys`).map((r) => ({ id: r.id, key: r.key, name: r.name, note: r.note || null, machineId: r.machineId, isActive: r.isActive === 1, createdAt: r.createdAt, access: keyAccessFromColumns(r.accessRestricted, r.accessAllow) })),
    combos: db.all(`SELECT * FROM combos`).map((r) => ({ id: r.id, name: r.name, kind: r.kind, models: parseJson(r.models, []), createdAt: r.createdAt, updatedAt: r.updatedAt })),
    modelAliases: {},
    customModels: [],
    mitmAlias: {},
    pricing: {},
    enabledModels: {},
  };

  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'mitmAlias'`)) out.mitmAlias[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);

  // Backup allow-list = combo-referenced models only (manual enable/disable ignored).
  // Includes all registry providers (even no-connection) so restore can't re-enable strays.
  const nodeKeyByPrefix = new Map();
  for (const n of out.providerNodes || []) {
    if (n?.prefix && n?.id) { nodeKeyByPrefix.set(n.prefix, n.id); nodeKeyByPrefix.set(n.id, n.id); }
  }
  const enabledByKey = new Map();
  const add = (raw) => {
    if (typeof raw !== "string") return;
    const idx = raw.indexOf("/");
    if (idx <= 0 || idx === raw.length - 1) return;
    const providerPart = raw.slice(0, idx);
    const modelId = raw.slice(idx + 1);
    for (const key of new Set([nodeKeyByPrefix.get(providerPart), modelStorageKey(resolveProviderId(providerPart)), modelStorageKey(providerPart)].filter(Boolean))) {
      if (!enabledByKey.has(key)) enabledByKey.set(key, new Set());
      enabledByKey.get(key).add(modelId);
    }
  };
  for (const combo of out.combos || []) for (const m of combo.models || []) add(m);
  const keys = new Set([
    ...out.providerConnections.map(c => modelStorageKey(c.provider)),
    ...out.customModels.map(m => m.providerAlias),
    ...Object.keys(PROVIDER_ID_TO_ALIAS).map(modelStorageKey),
    ...Object.keys(PROVIDER_ID_TO_ALIAS),
    ...Object.values(PROVIDER_ID_TO_ALIAS),
    ...enabledByKey.keys(),
  ]);
  for (const key of keys) {
    if (!key) continue;
    const onSet = enabledByKey.get(key) || new Set();
    const on = knownModelIds(key, out.customModels).filter(id => onSet.has(id));
    if (on.length) out.enabledModels[key] = on;
  }

  return out;
}

function upsertPayload(db, payload) {
  // Settings
  if (payload.settings) {
    db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(payload.settings)]);
  }

  for (const c of payload.providerConnections || []) {
    const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
    db.run(
      `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
    );
  }
  for (const n of payload.providerNodes || []) {
    const { id, type, name, createdAt, updatedAt, ...rest } = n;
    db.run(
      `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
      [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
    );
  }
  for (const p of payload.proxyPools || []) {
    const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
    db.run(
      `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
      [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
    );
  }
  for (const k of payload.apiKeys || []) {
    // Per-key access: a backup without `access` (older version) restores
    // unrestricted, exactly as before; a malformed `access` is refused.
    let access = KEY_ACCESS_UNRESTRICTED;
    if (k.access !== undefined) {
      const checked = validateKeyAccessInput(k.access);
      if (!checked.ok) throw new Error(`apiKeys ${k.id}: ${checked.error}`);
      access = checked.value;
    }
    const cols = keyAccessToColumns(access);
    db.run(
      `INSERT OR REPLACE INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      [k.id, k.key, k.name || null, k.machineId || null, k.isActive === false ? 0 : 1, k.createdAt || new Date().toISOString(), cols.accessRestricted, cols.accessAllow]
    );
  }
  for (const c of payload.combos || []) {
    db.run(
      `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
      [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
    );
  }
  for (const [a, m] of Object.entries(payload.modelAliases || {})) {
    db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
  }
  for (const m of payload.customModels || []) {
    const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
    db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
  }
  for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
    db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
  }
  for (const [provider, models] of Object.entries(payload.pricing || {})) {
    db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
  }
  // Restore from the allow-list: a model absent from it is disabled by
  // default. Backups written before enabledModels existed carry no choice,
  // so they leave every model enabled.
  if (payload.enabledModels !== undefined) {
    if (!payload.enabledModels || typeof payload.enabledModels !== "object" || Array.isArray(payload.enabledModels)) {
      throw new Error("enabledModels must be an object");
    }
    const enabled = payload.enabledModels;
    for (const [key, ids] of Object.entries(enabled)) {
      if (!Array.isArray(ids)) throw new Error(`enabledModels ${key}: expected an array`);
    }
    const customModels = [];
    for (const r of db.all(`SELECT value FROM kv WHERE scope = 'customModels'`)) customModels.push(parseJson(r.value, {}));
    const keys = new Set([
      ...Object.keys(enabled),
      ...(payload.providerConnections || []).map(c => modelStorageKey(c.provider)),
      ...customModels.map(m => m.providerAlias),
      ...Object.keys(PROVIDER_ID_TO_ALIAS).map(modelStorageKey),
      ...Object.keys(PROVIDER_ID_TO_ALIAS),
      ...Object.values(PROVIDER_ID_TO_ALIAS),
    ]);
    for (const key of keys) {
      const on = new Set(enabled[key] || []);
      const off = knownModelIds(key, customModels).filter(id => !on.has(id));
      if (off.length) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('disabledModels', ?, ?)`, [key, stringifyJson(off)]);
      }
    }
  }
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  db.transaction(() => {
    // Wipe all tables (keep _meta)
    db.run(`DELETE FROM settings`);
    db.run(`DELETE FROM providerConnections`);
    db.run(`DELETE FROM providerNodes`);
    db.run(`DELETE FROM proxyPools`);
    db.run(`DELETE FROM apiKeys`);
    db.run(`DELETE FROM combos`);
    db.run(`DELETE FROM kv WHERE scope IN ('modelAliases', 'customModels', 'mitmAlias', 'pricing', 'disabledModels')`);

    // Settings
    if (payload.settings) {
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(payload.settings)]);
    }

    for (const c of payload.providerConnections || []) {
      const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
      db.run(
        `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const n of payload.providerNodes || []) {
      const { id, type, name, createdAt, updatedAt, ...rest } = n;
      db.run(
        `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const p of payload.proxyPools || []) {
      const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
      db.run(
        `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const k of payload.apiKeys || []) {
      // Per-key access: a backup without `access` (older version) restores
      // unrestricted, exactly as before; a malformed `access` is refused.
      let access = KEY_ACCESS_UNRESTRICTED;
      if (k.access !== undefined) {
        const checked = validateKeyAccessInput(k.access);
        if (!checked.ok) throw new Error(`apiKeys ${k.id}: ${checked.error}`);
        access = checked.value;
      }
      const cols = keyAccessToColumns(access);
      db.run(
        `INSERT OR REPLACE INTO apiKeys(id, key, name, note, machineId, isActive, createdAt, accessRestricted, accessAllow) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [k.id, k.key, k.name || null, k.note || null, k.machineId || null, k.isActive === false ? 0 : 1, k.createdAt || new Date().toISOString(), cols.accessRestricted, cols.accessAllow]
      );
    }
    for (const c of payload.combos || []) {
      db.run(
        `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
      );
    }
    for (const [a, m] of Object.entries(payload.modelAliases || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
    }
    for (const m of payload.customModels || []) {
      const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
    }
    for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
    }
    for (const [provider, models] of Object.entries(payload.pricing || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
    }
    for (const [provider, offModels] of Object.entries(payload.disabledModels || {})) {
      if (Array.isArray(offModels) && offModels.length) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('disabledModels', ?, ?)`, [provider, stringifyJson(offModels)]);
      }
    }

    // Config import/sync: enable only models referenced by combos, disable others.
    // ponytail: resolves provider/model ids + provider-node prefixes; bare alias/nested-combo refs stay disabled.
    if (Array.isArray(payload.combos)) {
      const nodeKeyByPrefix = new Map();
      for (const n of payload.providerNodes || []) {
        if (n?.prefix && n?.id) {
          nodeKeyByPrefix.set(n.prefix, n.id);
          nodeKeyByPrefix.set(n.id, n.id);
        }
      }
      const enabledByKey = new Map();
      const add = (raw) => {
        if (typeof raw !== "string") return;
        const idx = raw.indexOf("/");
        if (idx <= 0 || idx === raw.length - 1) return;
        const providerPart = raw.slice(0, idx);
        const modelId = raw.slice(idx + 1);
        const keys = new Set([
          nodeKeyByPrefix.get(providerPart),
          modelStorageKey(resolveProviderId(providerPart)),
          modelStorageKey(providerPart),
        ].filter(Boolean));
        for (const key of keys) {
          if (!enabledByKey.has(key)) enabledByKey.set(key, new Set());
          enabledByKey.get(key).add(modelId);
        }
      };
      for (const combo of payload.combos) for (const m of combo?.models || []) add(m);

      const customModels = [];
      for (const r of db.all(`SELECT value FROM kv WHERE scope = 'customModels'`)) customModels.push(parseJson(r.value, {}));
      const keys = new Set([
        ...enabledByKey.keys(),
        ...(payload.providerConnections || []).map(c => modelStorageKey(c.provider)),
        ...customModels.map(m => m.providerAlias),
        ...Object.keys(PROVIDER_ID_TO_ALIAS).map(modelStorageKey),
        ...Object.keys(PROVIDER_ID_TO_ALIAS),
        ...Object.values(PROVIDER_ID_TO_ALIAS),
      ]);
      for (const key of keys) {
        const on = enabledByKey.get(key) || new Set();
        const off = knownModelIds(key, customModels).filter(id => !on.has(id));
        if (off.length) db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('disabledModels', ?, ?)`, [key, stringifyJson(off)]);
        else db.run(`DELETE FROM kv WHERE scope = ? AND key = ?`, ["disabledModels", key]);
      }
    }
  });

  return await exportDb();
}

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}
