// Live Nous Research free-tier catalogue.
//
// Nous's /v1/models endpoint returns hundreds of paid models plus embedding and
// image-only entries; the free chat tier is the subset with zero prompt AND
// completion price and text output. The registry's static `models` seed is only
// a snapshot — the free list rotates, so the provider page and the maintenance
// watch both read this live feed to detect newly published free models.

import { NOUS_MODELS_URL, normalizeNousFreeModels } from "open-sse/services/nous.js";

export const NOUS_FREE_FETCH_TIMEOUT_MS = 10_000;

/**
 * Fetch the live zero-cost text models from Nous.
 * @returns {Promise<Array<{ id: string, name: string, contextLength?: number }>>}
 */
export async function fetchNousFreeModels({ timeoutMs = NOUS_FREE_FETCH_TIMEOUT_MS } = {}) {
  try {
    const response = await fetch(NOUS_MODELS_URL, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return [];
    const payload = await response.json();
    return normalizeNousFreeModels(payload).filter((m) => typeof m?.id === "string" && m.id.trim());
  } catch {
    // Upstream hiccup: callers keep the static seed / last known list.
    return [];
  }
}
