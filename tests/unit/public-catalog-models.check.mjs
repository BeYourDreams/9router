import test from "node:test";
import assert from "node:assert/strict";
import { publicCatalogProviders, mergePublicCatalogModels } from "../../src/shared/utils/publicCatalogModels.js";

test("publicCatalogProviders picks no-auth providers with a modelsFetcher", () => {
  const providers = {
    opencode: { modelsFetcher: { url: "https://opencode.ai/zen/v1/models", type: "opencode-free" } },
    groq: { modelsFetcher: null },
    none: {},
  };
  assert.deepEqual(publicCatalogProviders(providers, ["opencode", "groq", "none", "missing"]), [
    { id: "opencode", fetcher: { url: "https://opencode.ai/zen/v1/models", type: "opencode-free" } },
  ]);
});

test("mergePublicCatalogModels appends live ids, keeps static rows, drops duplicates", () => {
  const rows = [
    { id: "muse-spark-1.2-contributor-free", name: "Muse Spark 1.2 Contributor Free", value: "oc/muse-spark-1.2-contributor-free", kind: "llm" },
  ];
  const catalog = [
    { id: "muse-spark-1.2-contributor-free", name: "Muse Spark 1.2" }, // duplicate
    { id: "mimo-v2.6-flash-free", name: "MiMo V2.6 Flash Free" },       // new (the reported case)
    { id: "", name: "bad" },                                              // invalid
  ];
  const merged = mergePublicCatalogModels({ alias: "oc", rows, catalog });
  assert.deepEqual(merged.map((m) => m.value), [
    "oc/muse-spark-1.2-contributor-free",
    "oc/mimo-v2.6-flash-free",
  ]);
  // static metadata preserved; appended row gets default kind
  assert.equal(merged[0].name, "Muse Spark 1.2 Contributor Free");
  assert.equal(merged[1].kind, "llm");
});

test("mergePublicCatalogModels is a no-op when catalogue is empty/unavailable", () => {
  const rows = [{ id: "a", name: "A", value: "p/a", kind: "llm" }];
  assert.deepEqual(mergePublicCatalogModels({ alias: "p", rows, catalog: [] }), rows);
  assert.deepEqual(mergePublicCatalogModels({ alias: "p", rows, catalog: null }), rows);
});

