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
    h.fetch.mockResolvedValue(okJson({ id: "gist-1", html_url: "https://gist/1" }));
    const out = await syncConfigToGist({ settings: WITH_TOKEN });
    expect(out).toEqual({ ok: true, gistId: "gist-1", htmlUrl: "https://gist/1" });

    const [url, init] = h.fetch.mock.calls[0];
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

  it("patches the known gist instead of creating a second one", async () => {
    h.fetch.mockResolvedValue(okJson({ id: "gist-9" }));
    await syncConfigToGist({ settings: { ...WITH_TOKEN, gistSyncId: "gist-9" } });
    const [url, init] = h.fetch.mock.calls[0];
    expect(url).toBe("https://api.github.com/gists/gist-9");
    expect(init.method).toBe("PATCH");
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
    expect(res).toEqual({ ok: true, file: "9router-config.json" });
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

  it("refuses without an id, and on an unreadable gist", async () => {
    await expect(restoreConfigFromGist({ settings: WITH_TOKEN })).rejects.toThrow(/required/);
    h.fetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({}), text: async () => "Not Found" });
    await expect(restoreConfigFromGist({ settings: { ...WITH_TOKEN, gistSyncId: "g" } })).rejects.toThrow(/404/);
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
    h.fetch.mockResolvedValue(okJson({ id: "gx" }));
    await mod.__test__.gistTick();
    expect(h.fetch).toHaveBeenCalledTimes(1);

    h.fetch.mockClear();
    h.getSettings.mockResolvedValue({ ...WITH_TOKEN, gistSyncLastAt: new Date().toISOString() });
    await mod.__test__.gistTick();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("records the failure and stamps lastAt so it retries on the interval", async () => {
    h.getSettings.mockResolvedValue(WITH_TOKEN);
    h.fetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({}), text: async () => "Bad credentials" });
    await mod.__test__.gistTick();
    const patch = h.updateSettings.mock.calls.at(-1)[0];
    expect(patch.gistSyncLastError).toMatch(/401/);
    expect(Number.isNaN(Date.parse(patch.gistSyncLastAt))).toBe(false);
  });
});
