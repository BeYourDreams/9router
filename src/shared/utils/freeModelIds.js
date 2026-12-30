/**
 * Free-tier detection for the lanes that mark free models in their ids:
 * OpenCode (oc / ocfv2 / ocz) uses a "-free" suffix, Nous uses ":free".
 * One OpenCode id never carries the suffix (big-pickle), and one used to be
 * dead upstream (deepseek-v4-flash-free).
 */
const KNOWN_FREE = new Set(["big-pickle"]);
const DEAD_FREE = new Set(["deepseek-v4-flash-free"]);
const FREE_SUFFIX_RE = /[-.:/]free$/i;

// The three OpenCode lanes.
export const OPENCODE_FREE_PROVIDER_IDS = [
  "opencode",
  "opencode-free-v2",
  "opencode-zen",
];

// Free-tier providers whose live catalogue exposes only the free rows via
// modelsFetcher ("nous-free") and whose ids are explicitly "<vendor>/<id>:free".
export const FREE_SUFFIX_PROVIDER_IDS = [...OPENCODE_FREE_PROVIDER_IDS, "nous"];

export function isFreeModelId(id) {
  if (typeof id !== "string" || !id || DEAD_FREE.has(id)) return false;
  return FREE_SUFFIX_RE.test(id) || KNOWN_FREE.has(id);
}

/**
 * Free models inside buildModelGroups()/ModelSelectModal-shaped groups, as
 * { id, value } pairs — value ("alias/model-id") is what callers add. Optional
 * providerIds narrows to those lanes (groups are keyed by provider id).
 */
export function collectFreeModelIds(groups, providerIds) {
  const allowed = providerIds ? new Set(providerIds) : null;
  const out = [];
  const seen = new Set();
  Object.entries(groups || {}).forEach(([providerId, group]) => {
    if (allowed && !allowed.has(providerId)) return;
    const models = Array.isArray(group?.models) ? group.models : [];
    models.forEach((model) => {
      const id = model?.id;
      const value = model?.value;
      if (!id || !value || seen.has(value) || !isFreeModelId(id)) return;
      seen.add(value);
      out.push({ id, value });
    });
  });
  return out;
}
