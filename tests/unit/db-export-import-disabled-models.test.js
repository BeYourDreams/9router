// Config backups store only enabled models; anything else is disabled on restore.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-db-models-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  for (const id of ["model-a", "model-b", "model-c"]) {
    await db.addCustomModel({ providerAlias: "mockprov", id });
  }
});

afterAll(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("config backup: provider model allow-list", () => {
  it("exports enabled models only, without the disabled list", async () => {
    await db.disableModels("mockprov", ["model-b"]);
    const backup = await db.exportDb();
    expect(backup.disabledModels).toBeUndefined();
    expect(backup.enabledModels.mockprov).toEqual(["model-a", "model-c"]);
  });

  it("restores the allow-list over stale target state and disables everything else", async () => {
    await db.enableModels("mockprov", []);
    await db.disableModels("mockprov", ["model-b"]);
    const backup = await db.exportDb();

    await db.enableModels("mockprov", []);
    await db.disableModels("mockprov", ["stale-model"]);
    await db.importDb(backup);
    expect(await db.getDisabledModels()).toEqual({ mockprov: ["model-b"] });

    const narrowed = { ...backup, enabledModels: { mockprov: ["model-a"] } };
    await db.importDb(narrowed);
    const disabled = await db.getDisabledModels();
    expect(disabled.mockprov).toEqual(["model-b", "model-c"]);
    // the allow-list is total: a provider it omits is disabled entirely
    expect(Object.keys(disabled).length).toBeGreaterThan(1);
  });

  it("old backups without enabledModels leave models enabled", async () => {
    await db.disableModels("mockprov", ["model-a"]);
    await db.importDb({});
    expect(await db.getDisabledModels()).toEqual({});
  });
});

describe("config import/sync: combo membership alone never disables models", () => {
  it("keeps models outside combos enabled", async () => {
    await db.enableModels("mockprov", []);
    const backup = await db.exportDb();
    await db.importDb({
      ...backup,
      combos: [{ id: "c1", name: "combo-1", models: ["mockprov/model-a"] }],
    });
    expect(await db.getDisabledModels()).toEqual({});
  });
});
