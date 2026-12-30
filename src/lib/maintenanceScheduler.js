// Periodic maintenance for combos and provider catalogues (Settings -> Scheduled
// Maintenance). Two independent halves, both off by default:
//
//   1. resetCombos: every N hours drop every combo's rotation / fallback / sticky
//      state, so the next request starts at the combo's first model again. This is
//      the configurable replacement for the old implicit UTC-midnight rollover
//      (open-sse/services/combo.js keeps no day scoping of its own any more).
//   2. watchProviders: every N hours re-read the selected providers' live
//      catalogues, register any new model as a custom model (which enables it) and
//      append it to the bottom of every combo (and enable it globally).
//
// Settings live in one blob:
//   maintenanceSchedule: {
//     resetCombos:    { enabled, intervalHours, lastRunAt },
//     watchProviders: { enabled, intervalHours, connections: { [providerId]: true }, lastRunAt, lastSeen: { [provider]: [ids] } },
//   }
//
// lastRunAt makes the interval survive restarts, lastSeen keeps a model from being
// re-announced after the upstream catalogue drops it for a while.

import { getSettings, updateSettings, getCombos, updateCombo, getCustomModels, addCustomModel, enableModels, disableModels, getProviderConnections } from "@/lib/localDb";
import { resetComboRotation } from "open-sse/services/combo.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { AI_PROVIDERS, FREE_PROVIDERS, getProviderAlias } from "@/shared/constants/providers.js";
import { isFreeModelId, OPENCODE_FREE_PROVIDER_IDS } from "@/shared/utils/freeModelIds";
import { fetchNousFreeModels } from "@/lib/modelCatalog/nousFree";

// Providers whose auto-detected additions and removals must stay strictly inside
// the free tier (paid models in the same catalogue are never touched).
const FREE_ONLY_PROVIDERS = new Set([...OPENCODE_FREE_PROVIDER_IDS, "nous"]);

export const MAINTENANCE_SETTINGS_KEY = "maintenanceSchedule";
export const HOUR_MS = 60 * 60 * 1000;
const TICK_MS = 5 * 60 * 1000;       // coarse tick; the interval gates the real work
const DEFAULT_RESET_HOURS = 24;
const DEFAULT_WATCH_HOURS = 6;

const g = (globalThis.__9rMaintenance ??= { timer: null, running: false, runningPromise: null });

const clampHours = (value, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(720, Math.max(1, Math.round(n)));
};

/** Normalized view of the stored schedule: defaults applied, both halves present. */
export function readMaintenanceSchedule(settings = {}) {
  const raw = settings?.[MAINTENANCE_SETTINGS_KEY] || {};
  const reset = raw.resetCombos || {};
  const watch = raw.watchProviders || {};
  return {
    resetCombos: {
      enabled: reset.enabled === true,
      intervalHours: clampHours(reset.intervalHours, DEFAULT_RESET_HOURS),
      lastRunAt: typeof reset.lastRunAt === "string" ? reset.lastRunAt : "",
    },
    watchProviders: {
      enabled: watch.enabled === true,
      intervalHours: clampHours(watch.intervalHours, DEFAULT_WATCH_HOURS),
      connections: Object.fromEntries(Object.entries(watch.connections || {}).filter(([, on]) => on === true)),
      lastRunAt: typeof watch.lastRunAt === "string" ? watch.lastRunAt : "",
      lastSeen: watch.lastSeen && typeof watch.lastSeen === "object" ? watch.lastSeen : {},
    },
  };
}

/** True when intervalHours elapsed since lastRunAt (unset/invalid stamp = always due). */
export function isDue(lastRunAt, intervalHours, nowMs = Date.now()) {
  if (!lastRunAt) return true;
  const last = Date.parse(lastRunAt);
  if (!Number.isFinite(last)) return true;
  return nowMs - last >= clampHours(intervalHours, 1) * HOUR_MS;
}

/**
 * Append a newly discovered model to the bottom of every combo. Existing picks
 * keep their priority order; the fresh model is enabled and available as a
 * fallback. Pure, so the scheduler and its tests share one rule.
 */
export function pinNewModelToCombos(combos, providerPrefix, modelId) {
  const seat = providerPrefix + "/" + modelId;
  const changed = [];
  for (const combo of combos || []) {
    const models = Array.isArray(combo.models) ? combo.models : [];
    if (models.includes(seat)) continue;
    changed.push({ ...combo, models: [...models, seat] });
  }
  return changed;
}

/**
 * New model ids of one catalogue against what has already been seen. Pure, so the
 * "announce once" rule is testable without a network or a database.
 */
export function diffNewModelIds(previousIds, currentIds) {
  const seen = new Set(Array.isArray(previousIds) ? previousIds : []);
  return (Array.isArray(currentIds) ? currentIds : []).filter((id) => id && !seen.has(id));
}

/**
 * Model ids that were seen before but are gone from the current catalogue: the
 * upstream rotated them away, so they are dead picks. OnlyFree narrows to the
 * free tier (the rotating lanes); a first sight (no previous list) never removes.
 */
export function diffVanishedModelIds(previousIds, currentIds, { onlyFree = false } = {}) {
  if (!Array.isArray(previousIds) || previousIds.length === 0) return [];
  const live = new Set((Array.isArray(currentIds) ? currentIds : []).filter(Boolean));
  return previousIds.filter((id) => id && !live.has(id) && (!onlyFree || isFreeModelId(id)));
}

/** Persist the combos whose model list actually changed. */
async function writeChangedCombos(before, after) {
  for (const combo of after) {
    const prev = before.find((c) => c.id === combo.id);
    if (!prev) continue;
    const same = prev.models.length === combo.models.length && prev.models.every((m, i) => m === combo.models[i]);
    if (!same) await updateCombo(combo.id, { models: combo.models });
  }
}

/** Run the combo-reset half. Returns true when it ran. */
export async function runResetCombos(settings, nowMs = Date.now()) {
  const cfg = readMaintenanceSchedule(settings).resetCombos;
  if (!cfg.enabled || !isDue(cfg.lastRunAt, cfg.intervalHours, nowMs)) return false;
  resetComboRotation();
  await updateSettings({
    [MAINTENANCE_SETTINGS_KEY]: {
      ...(settings?.[MAINTENANCE_SETTINGS_KEY] || {}),
      resetCombos: { ...cfg, lastRunAt: new Date(nowMs).toISOString() },
    },
  });
  console.log("[Maintenance] combo rotation reset");
  return true;
}

/**
 * Register ids never seen before for one provider and pin them into the combos.
 * lastSeen is the persisted per-provider catalogue; returns what was added.
 */
export async function applyNewProviderModels({ providerId, liveIds, lastSeen = {}, combos = [] }) {
  const alias = getProviderAlias(providerId);
  // Free-only lanes (OpenCode free, Nous) never auto-add paid models from the
  // same catalogue, even when a caller hands us a full /models list.
  const freeOnly = FREE_ONLY_PROVIDERS.has(providerId);
  const candidates = freeOnly ? liveIds.filter((id) => isFreeModelId(id)) : liveIds;
  const fresh = diffNewModelIds(lastSeen[providerId], candidates);

  // Rotating free catalogues: a model that disappeared from the live catalog is
  // no longer usable. Auto-disable it and strip it from combos to avoid dead picks.
  const removed = diffVanishedModelIds(lastSeen[providerId], liveIds, {
    onlyFree: freeOnly,
  });
  // Combos are rewritten once per pass: the removal below and the pinning above
  // both write models, and a second write per combo would drop the first change.
  let working = combos.map((combo) => ({ ...combo, models: Array.isArray(combo.models) ? [...combo.models] : [] }));
  if (removed.length > 0) {
    await disableModels(alias, removed);
    const targets = new Set(removed.map((id) => alias + "/" + id));
    for (const combo of working) {
      combo.models = combo.models.filter((m) => !targets.has(m));
    }
  }

  if (fresh.length === 0) {
    await writeChangedCombos(combos, working);
    return { added: [], pinned: [], removed };
  }

  const registered = new Set((await getCustomModels()).map((m) => m.providerAlias + "|" + m.id));
  for (const id of fresh) {
    if (!registered.has(alias + "|" + id)) await addCustomModel({ providerAlias: alias, id, type: "llm", name: id });
  }
  // A model enabled by hand must not stay hidden just because it is new.
  await enableModels(alias, fresh);

  // Work on a copy and write each combo once: writing from the original
  // snapshot per model would keep only the last pin.
  const pinned = [];
  for (const id of fresh) {
    const changed = pinNewModelToCombos(working, alias, id);
    for (const combo of changed) pinned.push(combo.name + " <- " + alias + "/" + id);
    if (changed.length) working = working.map((c) => changed.find((x) => x.id === c.id) || c);
  }
  await writeChangedCombos(combos, working);
  if (pinned.length) resetComboRotation();
  return { added: fresh, pinned, removed };
}

/** Static registry ids per provider, used when the live catalogue is unavailable. */
export function staticModelIds(providerId) {
  return getModelsByProviderId(providerId).map((m) => m.id);
}

// Call the models route's handler in-process: an HTTP round trip would have to
// pass the dashboard guard, and every provider-specific resolver already lives
// in that handler.
async function fetchLiveIds(connection) {
  const { NextRequest } = await import("next/server");
  // Nous free tier is a public zero-price text catalogue; reading it directly
  // avoids requiring an active Nous OAuth/API-key connection and never pulls
  // paid ids from the 400+ model catalogue.
  if (connection.provider === "nous") {
    const free = await fetchNousFreeModels();
    return free.length ? free.map((m) => m.id) : null;
  }
  // No-auth providers have no connection row: their catalogue is the public
  // modelsFetcher, served by the suggested-models route (filter included).
  if (connection.id === "noauth") {
    const fetcher = AI_PROVIDERS[connection.provider]?.modelsFetcher;
    if (!fetcher?.url || !fetcher?.type) return null;
    const { GET } = await import("@/app/api/providers/suggested-models/route.js");
    const query = new URLSearchParams({ url: fetcher.url, type: fetcher.type });
    const response = await GET(new NextRequest("http://localhost/api/providers/suggested-models?" + query));
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data.data) ? data.data.map((m) => m.id).filter(Boolean) : null;
  }
  const { GET } = await import("@/app/api/providers/[id]/models/route.js");
  // The handler reads request.nextUrl.searchParams, so it needs a NextRequest.
  const query = OPENCODE_FREE_PROVIDER_IDS.includes(connection.provider) ? "?free=1" : "";
  const request = new NextRequest("http://localhost/api/providers/" + connection.id + "/models" + query);
  const response = await GET(request, { params: Promise.resolve({ id: connection.id }) });
  if (!response.ok) return null;
  const data = await response.json();
  return Array.isArray(data.models) ? data.models.map((m) => m.id).filter(Boolean) : null;
}

/** One pass of the watch half across every selected connection. */
export async function runWatchProviders(settings, nowMs = Date.now()) {
  const cfg = readMaintenanceSchedule(settings).watchProviders;
  if (!cfg.enabled || !isDue(cfg.lastRunAt, cfg.intervalHours, nowMs)) return false;
  // connections keys are provider/node ids shown as chips in the UI (one per
  // active provider id or custom compatible node, not per account); the first
  // active connection of each selected id does the work.
  const selected = new Set(Object.keys(cfg.connections));
  if (selected.size === 0) return false;

  const byProvider = new Map();
  for (const c of await getProviderConnections()) {
    if (c && c.isActive !== false && selected.has(c.provider) && !byProvider.has(c.provider)) byProvider.set(c.provider, c);
  }
  for (const providerId of selected) {
    if (!byProvider.has(providerId) && (FREE_PROVIDERS[providerId]?.noAuth || providerId === "nous")) {
      byProvider.set(providerId, { id: "noauth", provider: providerId, isActive: true });
    }
  }
  const connections = [...byProvider.values()];
  const combos = await getCombos();
  const lastSeen = { ...cfg.lastSeen };
  const summary = [];
  for (const connection of connections) {
    let liveIds = null;
    try { liveIds = await fetchLiveIds(connection); } catch { liveIds = null; }
    if (!liveIds || liveIds.length === 0) continue;
    try {
      const result = await applyNewProviderModels({ providerId: connection.provider, liveIds, lastSeen, combos });
      lastSeen[connection.provider] = liveIds;
      if (result.baseline) summary.push(connection.provider + ": baseline recorded");
      else {
        const parts = [];
        if (result.added?.length) parts.push("+" + result.added.join(","));
        if (result.removed?.length) parts.push("-" + result.removed.join(","));
        if (parts.length) summary.push(connection.provider + ": " + parts.join(" "));
      }
    } catch (error) {
      console.warn("[Maintenance] provider watch failed for " + connection.provider + ":", error?.message || error);
    }
  }

  await updateSettings({
    [MAINTENANCE_SETTINGS_KEY]: {
      ...(settings?.[MAINTENANCE_SETTINGS_KEY] || {}),
      watchProviders: { ...cfg, lastSeen, lastRunAt: new Date(nowMs).toISOString() },
    },
  });
  if (summary.length) console.log("[Maintenance] new models: " + summary.join(" | "));
  return true;
}

async function tick() {
  if (g.running) return g.runningPromise;
  g.running = true;
  g.runningPromise = (async () => {
  try {
    const settings = await getSettings();
    await runResetCombos(settings);
    // Re-read: the reset half just persisted its own lastRunAt.
    await runWatchProviders(await getSettings());
  } catch (error) {
    console.warn("[Maintenance] tick failed:", error?.message || error);
  } finally {
    g.running = false;
    g.runningPromise = null;
  }
  })();
  return g.runningPromise;
}

export function startMaintenanceScheduler() {
  if (g.timer) return;
  console.log("[Maintenance] scheduler started");
  g.timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
  if (g.timer.unref) g.timer.unref();
  tick().catch(() => {});
}

export function stopMaintenanceScheduler() {
  if (!g.timer) return;
  clearInterval(g.timer);
  g.timer = null;
}

/** Start or stop the scheduler to match the saved settings. */
export function configureMaintenanceScheduler(settings) {
  const schedule = readMaintenanceSchedule(settings);
  if (schedule.resetCombos.enabled || schedule.watchProviders.enabled) startMaintenanceScheduler();
  else stopMaintenanceScheduler();
}

