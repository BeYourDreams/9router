// Providers that publish a public model API (registry `modelsFetcher`) serve a
// catalogue that drifts from the registry's static `models` seed: OpenCode Free
// still shipped 4 ids while the live free lane serves 11. A picker built from the
// seed alone therefore reported a served model (oc/mimo-v2.6-flash-free — the
// capacity adapter's default) under "Not in list".
//
// Pure helpers (no imports) so every picker merges the catalogue the same way.

// No-auth providers that expose a public catalogue: [{ id, fetcher: { url, type } }]
export function publicCatalogProviders(providers = {}, noAuthProviderIds = []) {
  return noAuthProviderIds
    .map((id) => ({ id, fetcher: providers[id]?.modelsFetcher }))
    .filter((entry) => entry.fetcher?.url && entry.fetcher?.type);
}

// Merge a public catalogue into a provider's rows: rows keep their order and
// metadata, catalogue rows are appended, duplicates (by picker value) dropped.
export function mergePublicCatalogModels({ alias, rows = [], catalog = [] }) {
  const seen = new Set(rows.map((row) => row.value));
  const merged = [...rows];
  for (const model of catalog || []) {
    if (!model?.id) continue;
    const value = `${alias}/${model.id}`;
    if (seen.has(value)) continue;
    seen.add(value);
    merged.push({ id: model.id, name: model.name || model.id, value, kind: "llm" });
  }
  return merged;
}
