import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  settings: {},
  exportDb: vi.fn(),
  importDb: vi.fn(),
  updateSettings: vi.fn(),
  getSettings: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@/lib/db/index.js", () => ({ exportDb: h.exportDb, importDb: h.importDb }));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({
  getSettings: h.getSettings,
  updateSettings: h.updateSettings,
}));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));

const mod = await import("@/lib/gistSync.js");
const { shouldSyncNow, normalizeGistIntervalMinutes, syncConfigToGist, restoreConfigFromGist } = mod;

const okJson = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });
const WITH_TOKEN = { gistSyncEnabled: true, gistSyncToken: "tok-1", gistSyncFilename: "9router-config.json" };

beforeEach(() => {
  h.settings = { gistSyncToken: "gh_token_123456", gistSyncFilename: "9router-config.json" };
  h.getSettings.mockResolvedValue(h.settings);
  h.updateSettings.mockResolvedValue(h.settings);
  h.exportDb.mockResolvedValue({ settings: { gistSyncToken: "gh_token_123456", password: "x" } });
  h.importDb.mockResolvedValue({});
  global.fetch = h.fetch;
  h.fetch.mockReset();
});

describe("gist sync gating", () => {
  it("only runs when enabled with a token, after the interval elapses", () => {
    expect(shouldSyncNow({ ...WITH_TOKEN, gistSyncEnabled: false })).toBe(false);
    expect(shouldSyncNow({ ...WITH_TOKEN, gistSyncToken: "  " })).toBe(false);
    expect(shouldSyncNow(WITH_TOKEN)).toBe(true);

    const now = Date.now();
    const fresh = { ...WITH_TOKEN, gistSyncLastAt: new Date(now - 60_000).toISOString(), gistSyncIntervalMinutes: 10 };
    expect(shouldSyncNow(fresh, now)).toBe(false);
    const stale = { ...fresh, gistSyncLastAt: new Date(now - 11 * 60_000).toISOString() };
    expect(shouldSyncNow(stale, now)).toBe(true);
    expect(shouldSyncNow({ ...stale, gistSyncIntervalMinutes: 1 }, now)).toBe(true);
  });

  it("clamps the interval into 1..1440 minutes", () => {
    expect(normalizeGistIntervalMinutes("0")).toBe(1);
    expect(normalizeGistIntervalMinutes(9999)).toBe(1440);
    expect(normalizeGistIntervalMinutes("abc")).toBe(10);
    expect(normalizeGistIntervalMinutes(15)).toBe(15);
  });
});

describe("syncConfigToGist", () => {
  it("creates a gist and never uploads the sync token itself", async () => {
    h.fetch
      .mockResolvedValueOnce(okJson([])) // findReusableGistId: no existing gist
      .mockResolvedValueOnce(okJson({ id: "gist-1", html_url: "https://gist/1" })); // POST
    const out = await syncConfigToGist({ settings: WITH_TOKEN });
    expect(out).toEqual({ ok: true, gistId: "gist-1", htmlUrl: "https://gist/1" });

    expect(h.fetch.mock.calls[0][0]).toBe("https://api.github.com/gists?per_page=100");
    const [url, init] = h.fetch.mock.calls[1];
    expect(url).toBe("https://api.github.com/gists");
    expect(init.method).toBe("POST");
    expect(init.signal instanceof AbortSignal).toBe(true);
    expect(init.headers.Authorization).toBe("Bearer tok-1");
    const sent = JSON.parse(init.body);
    expect(sent.public).toBe(false);
    expect(JSON.parse(sent.files["9router-config.json"].content).settings.gistSyncToken).toBe("");
    expect(JSON.parse(sent.files["9router-config.json"].content).settings.password).toBe("x");
    expect(h.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({ gistSyncId: "gist-1", gistSyncLastError: "" }),
    );
  });

  it("reuses an existing gist when local id is missing (no duplicate POST)", async () => {
    const remote = JSON.stringify({ settings: { gistSyncToken: "", cloudEnabled: true } }, null, 2);
    h.exportDb.mockResolvedValue({ settings: { gistSyncToken: "tok-1", cloudEnabled: true } });
    h.fetch
      .mockResolvedValueOnce(okJson([{ id: "old-1", description: "9Router config backup (auto-sync)", files: { "9router-config.json": {} } }]))
      .mockResolvedValueOnce(okJson({ id: "old-1", html_url: "https://g/old-1", files: { "9router-config.json": { content: remote } } }));
    const out = await syncConfigToGist({ settings: WITH_TOKEN });
    expect(out).toEqual({ ok: true, skipped: true, gistId: "old-1", htmlUrl: "https://g/old-1" });
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(h.fetch.mock.calls[0][0]).toBe("https://api.github.com/gists?per_page=100");
    expect(h.fetch.mock.calls[1][0]).toBe("https://api.github.com/gists/old-1");
    expect(h.fetch.mock.calls[1][1].method).toBeUndefined(); // GET
    expect(h.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ gistSyncId: "old-1" }));
  });

  it("serializes concurrent syncs so only one create runs", async () => {
    let resolveList;
    const listPromise = new Promise((r) => { resolveList = r; });
    h.fetch
      .mockImplementationOnce(() => listPromise) // first call: list (hangs)
      .mockResolvedValueOnce(okJson({ id: "gist-1", html_url: "https://gist/1" })); // POST
    const p1 = syncConfigToGist({ settings: WITH_TOKEN });
    const p2 = syncConfigToGist({ settings: WITH_TOKEN });
    resolveList(okJson([]));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(h.fetch).toHaveBeenCalledTimes(2); // list + one POST, not duplicated
  });

  it("patches the known gist instead of creating a second one", async () => {
    h.fetch.mockResolvedValue(okJson({ id: "gist-9" }));
    await syncConfigToGist({ settings: { ...WITH_TOKEN, gistSyncId: "gist-9" } });
    expect(h.fetch.mock.calls[0][0]).toBe("https://api.github.com/gists/gist-9");
    const [url, init] = h.fetch.mock.calls[1];
    expect(url).toBe("https://api.github.com/gists/gist-9");
    expect(init.method).toBe("PATCH");
  });

  // The gist keeps every revision: an unchanged config must not create one.
  it("skips the write when the remote copy already matches", async () => {
    const remote = JSON.stringify({ settings: { gistSyncToken: "", cloudEnabled: true } }, null, 2);
    h.exportDb.mockResolvedValue({ settings: { gistSyncToken: "tok-1", gistSyncLastAt: "2020-01-01T00:00:00.000Z", gistSyncLastError: "boom", cloudEnabled: true } });
    h.fetch.mockResolvedValue(okJson({ id: "gist-9", html_url: "https://g/9", files: { "9router-config.json": { content: remote } } }));

    const out = await syncConfigToGist({ settings: { ...WITH_TOKEN, gistSyncId: "gist-9" } });
    expect(out).toEqual({ ok: true, skipped: true, gistId: "gist-9", htmlUrl: "https://g/9" });
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({ gistSyncLastError: "", gistSyncLastAt: expect.any(String) }),
    );
  });

  it("pushes when the remote copy differs, and never trusts a truncated read", async () => {
    h.fetch.mockResolvedValue(okJson({ id: "gist-9", files: { "9router-config.json": { content: "{\"settings\":{}}" } } }));
    await syncConfigToGist({ settings: { ...WITH_TOKEN, gistSyncId: "gist-9" } });
    expect(h.fetch.mock.calls[1][1].method).toBe("PATCH");

    h.fetch.mockReset();
    h.fetch.mockResolvedValue(okJson({ id: "gist-9", files: { "9router-config.json": { truncated: true, content: "" } } }));
    await syncConfigToGist({ settings: { ...WITH_TOKEN, gistSyncId: "gist-9" } });
    expect(h.fetch.mock.calls[1][1].method).toBe("PATCH");
  });

  it("still writes when the remote read fails, so a backup is never lost", async () => {
    h.fetch
      .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({}), text: async () => "secondary rate limit" })
      .mockResolvedValueOnce(okJson({ id: "gist-9" }));
    const out = await syncConfigToGist({ settings: { ...WITH_TOKEN, gistSyncId: "gist-9" } });
    expect(out).toEqual({ ok: true, gistId: "gist-9", htmlUrl: "" });
    expect(h.fetch.mock.calls[1][1].method).toBe("PATCH");
  });

  it("re-reads after a 409 and treats it as synced when remote already matches", async () => {
    const remote = JSON.stringify({ settings: { gistSyncToken: "", cloudEnabled: true } }, null, 2);
    h.exportDb.mockResolvedValue({ settings: { gistSyncToken: "tok-1", cloudEnabled: true } });
    h.fetch
      .mockResolvedValueOnce(okJson({ id: "gist-9", files: { "9router-config.json": { content: "{\"settings\":{}}" } } })) // GET: differs
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({}), text: async () => "Gist cannot be updated." }) // PATCH: 409
      .mockResolvedValueOnce(okJson({ id: "gist-9", html_url: "https://g/9", files: { "9router-config.json": { content: remote } } })); // re-read: matches
    const out = await syncConfigToGist({ settings: { ...WITH_TOKEN, gistSyncId: "gist-9" } });
    expect(out).toEqual({ ok: true, skipped: true, gistId: "gist-9", htmlUrl: "https://g/9" });
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });

  it("retries once on 409 conflict (last-write-wins) and succeeds", async () => {
    h.fetch
      .mockResolvedValueOnce(okJson({ id: "gist-9", files: { "9router-config.json": { content: "{\"settings\":{}}" } } })) // GET: differs
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({}), text: async () => "Gist cannot be updated." }) // PATCH: 409
      .mockResolvedValueOnce(okJson({ id: "gist-9", html_url: "https://g/9", files: { "9router-config.json": { content: "{\"settings\":{\"other\":1}}" } } })) // re-read: differs
      .mockResolvedValueOnce(okJson({ id: "gist-9", html_url: "https://g/9" })); // retry PATCH: ok
    const out = await syncConfigToGist({ settings: { ...WITH_TOKEN, gistSyncId: "gist-9" } });
    expect(out).toEqual({ ok: true, gistId: "gist-9", htmlUrl: "https://g/9" });
    expect(h.fetch).toHaveBeenCalledTimes(4);
    expect(h.fetch.mock.calls[3][1].method).toBe("PATCH");
  });

  it("surfaces an actionable error when 409 retry also fails", async () => {
    h.fetch
      .mockResolvedValueOnce(okJson({ id: "gist-9", files: { "9router-config.json": { content: "{\"settings\":{}}" } } })) // GET
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({}), text: async () => "Gist cannot be updated." }) // PATCH
      .mockResolvedValueOnce(okJson({ id: "gist-9", files: { "9router-config.json": { content: "{\"settings\":{}}" } } })) // re-read: still differs
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({}), text: async () => "Gist cannot be updated." }); // retry PATCH: 409
    await expect(syncConfigToGist({ settings: { ...WITH_TOKEN, gistSyncId: "gist-9" } })).rejects.toThrow(/clear gistSyncId/);
  });

  it("leaves the per-machine sync bookkeeping out of the payload", () => {
    const s = mod.__test__.sanitizeForGist({
      settings: { gistSyncToken: "t", gistSyncLastAt: "2020-01-01T00:00:00.000Z", gistSyncLastError: "x", gistSyncId: "g1" },
      combos: [1],
    });
    expect(s.settings).toEqual({ gistSyncToken: "", gistSyncId: "g1" });
    expect(s.combos).toEqual([1]);
  });

  it("requires a token", async () => {
    await expect(syncConfigToGist({ settings: { gistSyncToken: "" } })).rejects.toThrow(/not configured/);
  });
});

describe("restoreConfigFromGist", () => {
  it("imports the gist copy and keeps the local credentials", async () => {
    h.fetch.mockResolvedValue(
      okJson({
        files: {
          "9router-config.json": {
            content: JSON.stringify({ settings: { gistSyncToken: "", cloudEnabled: true }, combos: [] }),
          },
        },
      }),
    );
    const res = await restoreConfigFromGist({ settings: { ...WITH_TOKEN, gistSyncId: "g1", gistSyncIntervalMinutes: 15 } });
    expect(res).toEqual({ ok: true, file: "9router-config.json", gistId: "g1" });
    expect(h.fetch.mock.calls[0][0]).toBe("https://api.github.com/gists/g1");
    expect(h.fetch.mock.calls[0][1].signal instanceof AbortSignal).toBe(true);
    const payload = h.importDb.mock.calls[0][0];
    expect(payload.settings.gistSyncToken).toBe("tok-1");
    expect(payload.settings.gistSyncId).toBe("g1");
    expect(payload.settings.cloudEnabled).toBe(true);
  });

  it("falls back to the first file when the configured name is gone", async () => {
    h.fetch.mockResolvedValue(okJson({ files: { "other.json": { content: JSON.stringify({ settings: {} }) } } }));
    const res = await restoreConfigFromGist({ settings: { ...WITH_TOKEN, gistSyncId: "g1" } });
    expect(res.file).toBe("other.json");
  });

  it("auto-discovers gist id when missing, and errors when none found / unreadable", async () => {
    h.fetch
      .mockResolvedValueOnce(okJson([{ id: "found-1", description: "9Router config backup (auto-sync)", files: { "9router-config.json": {} } }]))
      .mockResolvedValueOnce(okJson({ files: { "9router-config.json": { content: JSON.stringify({ settings: {} }) } } }));
    const res = await restoreConfigFromGist({ settings: WITH_TOKEN });
    expect(res).toEqual(expect.objectContaining({ ok: true, gistId: "found-1", file: "9router-config.json" }));
    expect(h.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ gistSyncId: "found-1" }));

    h.fetch.mockReset();
    h.fetch.mockResolvedValueOnce(okJson([])); // no reusable gist
    await expect(restoreConfigFromGist({ settings: WITH_TOKEN })).rejects.toThrow(/no matching gist/i);

    h.fetch.mockReset();
    h.fetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({}), text: async () => "Not Found" });
    await expect(restoreConfigFromGist({ settings: { ...WITH_TOKEN, gistSyncId: "g" } })).rejects.toThrow(/404/);
  });
});

describe("backup encryption", () => {
  it("round-trips with password and rejects wrong password", async () => {
    const plain = JSON.stringify({ a: 1, b: "x" });
    const enc = await mod.__test__.encryptBackup(plain, "pw-1");
    expect(enc).not.toBe(plain);
    expect(mod.__test__.isEncryptedBackup(enc)).toBe(true);
    expect(mod.__test__.decryptBackup(enc, "pw-1")).toBe(plain);
    expect(() => mod.__test__.decryptBackup(enc, "wrong")).toThrow(/wrong password|decrypt/i);
    expect(mod.__test__.decryptBackup(plain, "pw-1")).toBe(plain); // plaintext passthrough
  });

  it("uploads encrypted content and restores it", async () => {
    h.exportDb.mockResolvedValue({ settings: { gistSyncToken: "tok-1", cloudEnabled: true } });
    h.fetch
      .mockResolvedValueOnce(okJson([]))
      .mockResolvedValueOnce(okJson({ id: "g1", html_url: "https://g/1" }));
    await syncConfigToGist({ settings: { ...WITH_TOKEN, gistSyncPassword: "secret" } });
    const sent = h.fetch.mock.calls[1][1].body;
    const content = JSON.parse(sent).files["9router-config.json"].content;
    expect(mod.__test__.isEncryptedBackup(content)).toBe(true);
    expect(content.startsWith("9r-enc:v1:")).toBe(true);

    // restore decrypts
    h.fetch.mockReset();
    h.fetch.mockResolvedValue(okJson({ files: { "9router-config.json": { content } } }));
    const res = await restoreConfigFromGist({ settings: { ...WITH_TOKEN, gistSyncId: "g1", gistSyncPassword: "secret" } });
    expect(res).toEqual({ ok: true, file: "9router-config.json" });
    const payload = h.importDb.mock.calls.at(-1)[0];
    expect(payload.settings.cloudEnabled).toBe(true);
    expect(payload.settings.gistSyncPassword).toBe("secret");
  });

  it("fails clearly when backup is encrypted but password missing", async () => {
    h.fetch.mockResolvedValue(okJson({ files: { "9router-config.json": { content: "9r-enc:v1:AAAA" } } }));
    await expect(restoreConfigFromGist({ settings: { ...WITH_TOKEN, gistSyncId: "g1", gistSyncPassword: "" } })).rejects.toThrow(/encrypted/i);
  });
});

describe("scheduler", () => {
  it("is defined, idempotent, and uploads only when due", async () => {
    expect(typeof mod.startGistSyncScheduler).toBe("function");
    const spy = vi.spyOn(globalThis, "setInterval");
    mod.startGistSyncScheduler();
    mod.startGistSyncScheduler();
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();

    h.getSettings.mockResolvedValue(WITH_TOKEN);
    h.fetch
      .mockResolvedValueOnce(okJson([]))
      .mockResolvedValueOnce(okJson({ id: "gx" }));
    await mod.__test__.gistTick();
    expect(h.fetch).toHaveBeenCalledTimes(2); // list + POST

    h.fetch.mockClear();
    h.getSettings.mockResolvedValue({ ...WITH_TOKEN, gistSyncLastAt: new Date().toISOString() });
    await mod.__test__.gistTick();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("records the failure and stamps lastAt so it retries on the interval", async () => {
    h.getSettings.mockResolvedValue(WITH_TOKEN);
    h.fetch
      .mockResolvedValueOnce(okJson([]))
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}), text: async () => "Bad credentials" });
    await mod.__test__.gistTick();
    const patch = h.updateSettings.mock.calls.at(-1)[0];
    expect(patch.gistSyncLastError).toMatch(/401/);
    expect(Number.isNaN(Date.parse(patch.gistSyncLastAt))).toBe(false);
  });
});
