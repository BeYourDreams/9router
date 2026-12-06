import { exportDb, importDb } from "@/lib/db/index.js";
import { getSettings, updateSettings } from "@/lib/db/repos/settingsRepo.js";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";

const GIST_API = "https://api.github.com/gists";
const TICK_MS = 60 * 1000;
// Without this a dead upstream proxy parks one attempt (and every tick with it)
// for minutes: undici's own connect timeout is far longer than the sync interval.
const REQUEST_TIMEOUT_MS = 30 * 1000;

export function normalizeGistIntervalMinutes(value) {
  const n = Number(value);
  const min = Number.isFinite(n) ? Math.round(n) : 10;
  return Math.min(Math.max(min, 1), 1440);
}

function gistIntervalMs(settings) {
  return normalizeGistIntervalMinutes(settings?.gistSyncIntervalMinutes) * 60_000;
}

// Pure gating so the scheduler is testable without a clock.
export function shouldSyncNow(settings, now = Date.now()) {
  if (settings?.gistSyncEnabled !== true) return false;
  if (!(settings.gistSyncToken || "").trim()) return false;
  const last = Date.parse(settings.gistSyncLastAt || "");
  if (!Number.isFinite(last)) return true;
  return now - last >= gistIntervalMs(settings);
}

// The uploaded copy must never carry the token that writes it, otherwise a
// leaked gist is a self-renewing credential. Ceiling: apiKeys / OAuth tokens
// still ship, same as the local backup file.
function sanitizeForGist(payload) {
  return { ...payload, settings: { ...(payload.settings || {}), gistSyncToken: "" } };
}

function gistHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: "Bearer " + token,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "9Router-GistSync",
  };
}

export async function syncConfigToGist(opts = {}) {
  const settings = opts.settings || (await getSettings());
  const token = (settings.gistSyncToken || "").trim();
  if (!token) {
    throw new Error("GitHub token (gistSyncToken) is not configured");
  }
  const filename = settings.gistSyncFilename || "9router-config.json";
  const payload = await exportDb();
  const contentStr = JSON.stringify(sanitizeForGist(payload), null, 2);

  let gistId = (settings.gistSyncId || "").trim();
  const res = gistId
    ? await fetch(GIST_API + "/" + gistId, {
        method: "PATCH",
        headers: { ...gistHeaders(token), "Content-Type": "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({ files: { [filename]: { content: contentStr } } }),
      })
    : await fetch(GIST_API, {
        method: "POST",
        headers: { ...gistHeaders(token), "Content-Type": "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({
          description: "9Router config backup (auto-sync)",
          public: false,
          files: { [filename]: { content: contentStr } },
        }),
      });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error("GitHub Gist API " + res.status + ": " + text.slice(0, 300));
  }
  const data = await res.json();
  const newGistId = data.id || gistId;
  await updateSettings({
    gistSyncId: newGistId,
    gistSyncLastAt: new Date().toISOString(),
    gistSyncLastError: "",
  });
  return { ok: true, gistId: newGistId, htmlUrl: data.html_url || "" };
}

export async function restoreConfigFromGist(opts = {}) {
  const settings = opts.settings || (await getSettings());
  const token = (settings.gistSyncToken || "").trim();
  const gistId = (settings.gistSyncId || "").trim();
  if (!token || !gistId) {
    throw new Error("GitHub token and gist id are required to restore");
  }

  const res = await fetch(GIST_API + "/" + gistId, { headers: gistHeaders(token), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error("GitHub Gist API " + res.status + ": " + text.slice(0, 300));
  }
  const data = await res.json();
  const files = data.files || {};
  const preferred = settings.gistSyncFilename || "9router-config.json";
  const name = files[preferred] ? preferred : Object.keys(files)[0];
  if (!name || !files[name]?.content) throw new Error("Gist has no readable config file");

  const payload = JSON.parse(files[name].content);
  // Keep this machine's sync credentials: sync strips the token from the upload,
  // and the local enable flag / gist id must survive a restore.
  payload.settings = {
    ...(payload.settings || {}),
    gistSyncToken: token,
    gistSyncId: gistId,
    gistSyncEnabled: settings.gistSyncEnabled === true,
    gistSyncFilename: preferred,
    gistSyncIntervalMinutes: normalizeGistIntervalMinutes(settings.gistSyncIntervalMinutes),
  };
  await importDb(payload);
  await updateSettings({ gistSyncLastError: "" });

  // Same follow-up the local import route does: restored proxy settings apply now.
  try {
    applyOutboundProxyEnv(await getSettings());
  } catch (err) {
    console.warn("[GistSync] post-restore proxy env failed:", err?.message);
  }
  return { ok: true, file: name };
}

// One 60s timer for the whole process: reading the interval from settings each
// tick means a changed `gistSyncIntervalMinutes` needs no timer restart.
let timer = null;
let inFlight = null;

async function gistTick() {
  if (inFlight) return inFlight;
  let settings;
  try {
    settings = await getSettings();
  } catch {
    return;
  }
  if (!shouldSyncNow(settings)) return;
  inFlight = syncConfigToGist({ settings })
    .then((r) => {
      console.log("[GistSync] synced gist " + r.gistId);
    })
    .catch(async (error) => {
      const message = String(error?.message || error).slice(0, 500);
      console.warn("[GistSync] failed:", message);
      // Stamping lastAt on failure too: a dead token must retry on the
      // configured interval, not every 60s.
      try {
        await updateSettings({ gistSyncLastError: message, gistSyncLastAt: new Date().toISOString() });
      } catch { /* best effort */ }
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

export function startGistSyncScheduler() {
  if (timer) return;
  console.log("[GistSync] scheduler started");
  timer = setInterval(() => {
    gistTick().catch(() => {});
  }, TICK_MS);
  if (timer.unref) timer.unref();
  // First sync shortly after boot instead of after a full interval.
  const kickoff = setTimeout(() => gistTick().catch(() => {}), 5_000);
  if (kickoff.unref) kickoff.unref();
}

export const __test__ = { gistTick, sanitizeForGist };
