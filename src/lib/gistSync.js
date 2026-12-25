import crypto from "node:crypto";
import { promisify } from "node:util";

import { exportDb, importDb } from "@/lib/db/index.js";
import { getSettings, updateSettings } from "@/lib/db/repos/settingsRepo.js";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";

const scrypt = promisify(crypto.scrypt);

const GIST_API = "https://api.github.com/gists";
const GIST_DESC = "9Router config backup (auto-sync)";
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

function lastAt(settings, field) {
  // ponytail: compat — fall back to legacy gistSyncLastAt.
  const v = settings?.[field] || settings?.gistSyncLastAt || "";
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : NaN;
}

// Pure gating so the scheduler is testable without a clock.
export function shouldUploadNow(settings, now = Date.now()) {
  const enabled = settings?.gistSyncAutoUploadEnabled === true
    || (settings?.gistSyncEnabled === true && settings?.gistSyncAutoUploadEnabled === undefined);
  if (!enabled) return false;
  if (!(settings.gistSyncToken || "").trim()) return false;
  const last = lastAt(settings, "gistSyncLastUploadAt");
  if (!Number.isFinite(last)) return true;
  return now - last >= gistIntervalMs(settings);
}

export function shouldDownloadNow(settings, now = Date.now()) {
  if (settings?.gistSyncAutoDownloadEnabled !== true) return false;
  if (!(settings.gistSyncToken || "").trim()) return false;
  // gistId may be auto-discovered during restore (same as upload path).
  const last = lastAt(settings, "gistSyncLastDownloadAt");
  if (!Number.isFinite(last)) return true;
  return now - last >= gistIntervalMs(settings);
}

// Compat alias.
export const shouldSyncNow = shouldUploadNow;

// The uploaded copy must never carry the token that writes it, otherwise a
// leaked gist is a self-renewing credential. Ceiling: apiKeys / OAuth tokens
// still ship, same as the local backup file.
function sanitizeForGist(payload) {
  const settings = { ...(payload.settings || {}), gistSyncToken: "" };
  delete settings.gistSyncLastAt;
  delete settings.gistSyncLastUploadAt;
  delete settings.gistSyncLastDownloadAt;
  delete settings.gistSyncLastError;
  delete settings.gistSyncPassword;
  // keep enabled flags/interval/id/filename so a restore can see intent, but
  // credentials stay local.
  return { ...payload, settings };
}

function gistHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: "Bearer " + token,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "9Router-GistSync",
  };
}

async function getGist(token, gistId) {
  const res = await fetch(GIST_API + "/" + gistId, {
    headers: gistHeaders(token),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error("GitHub Gist API " + res.status + ": " + text.slice(0, 300));
  }
  return res.json();
}

async function findReusableGistId(token, filename) {
  const res = await fetch(GIST_API + "?per_page=100", {
    headers: gistHeaders(token),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) return "";
  const list = await res.json().catch(() => []);
  if (!Array.isArray(list)) return "";
  const hit = list.find((g) => g?.description === GIST_DESC && g?.files?.[filename]);
  return hit?.id || "";
}

const ENC_PREFIX = "9r-enc:v1:";

export async function encryptBackup(plainText, password) {
  const pw = String(password || "");
  if (!pw) return plainText;
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ENC_PREFIX + Buffer.concat([salt, iv, tag, ct]).toString("base64");
}

export function decryptBackup(text, password) {
  const raw = String(text || "");
  if (!raw.startsWith(ENC_PREFIX)) return raw;
  const pw = String(password || "");
  if (!pw) throw new Error("Backup is encrypted but gistSyncPassword is not set");
  const buf = Buffer.from(raw.slice(ENC_PREFIX.length), "base64");
  if (buf.length < 16 + 12 + 16 + 1) throw new Error("Encrypted backup is malformed");
  const salt = buf.subarray(0, 16);
  const iv = buf.subarray(16, 28);
  const tag = buf.subarray(28, 44);
  const ct = buf.subarray(44);
  const key = crypto.scryptSync(pw, salt, 32);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Failed to decrypt backup (wrong password or corrupted data)");
  }
}

export function isEncryptedBackup(text) {
  return String(text || "").startsWith(ENC_PREFIX);
}

// Shared lock: scheduler tick and manual sync-now must not race into two POSTs.
// globalThis: instrumentation + bootstrap may load this module under different specifiers.
const g = globalThis;
if (g.__gistSyncLastHash === undefined) g.__gistSyncLastHash = "";

export function syncConfigToGist(opts = {}) {
  if (globalThis.__gistSyncInFlight) return globalThis.__gistSyncInFlight;
  const p = syncConfigToGistUnlocked(opts);
  globalThis.__gistSyncInFlight = p;
  // ponytail: cleanup-only branch; caller owns the rejection.
  void p.finally(() => { if (globalThis.__gistSyncInFlight === p) globalThis.__gistSyncInFlight = null; }).catch(() => {});
  return p;
}

async function syncConfigToGistUnlocked(opts = {}) {
  const settings = opts.settings || (await getSettings());
  const token = (settings.gistSyncToken || "").trim();
  if (!token) {
    throw new Error("GitHub token (gistSyncToken) is not configured");
  }
  const filename = settings.gistSyncFilename || "9router-config.json";
  const backupPassword = String(settings.gistSyncPassword || "");
  const payload = await exportDb();
  const contentStr = await encryptBackup(JSON.stringify(sanitizeForGist(payload), null, 2), backupPassword);

  let gistId = (settings.gistSyncId || "").trim();
  if (!gistId) {
    gistId = await findReusableGistId(token, filename).catch(() => "");
    if (gistId) await updateSettings({ gistSyncId: gistId }).catch(() => {});
  }

  // Gists keep every revision, so an unchanged config must not be pushed.
  if (gistId) {
    const remote = await getGist(token, gistId).catch(() => null);
    const file = remote?.files?.[filename];
    if (file && !file.truncated && file.content === contentStr) {
      await updateSettings({ gistSyncLastUploadAt: new Date().toISOString(), gistSyncLastError: "" });
      g.__gistSyncLastHash = contentStr; // same content we would download
      return { ok: true, skipped: true, gistId, htmlUrl: remote.html_url || "" };
    }
  }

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
          description: GIST_DESC,
          public: false,
          files: { [filename]: { content: contentStr } },
        }),
      });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (res.status === 409 && gistId) {
      const remote = await getGist(token, gistId).catch(() => null);
      const file = remote?.files?.[filename];
      if (file && !file.truncated && file.content === contentStr) {
        await updateSettings({ gistSyncLastUploadAt: new Date().toISOString(), gistSyncLastError: "" }).catch(() => {});
        return { ok: true, skipped: true, gistId, htmlUrl: remote?.html_url || "" };
      }
      const retry = await fetch(GIST_API + "/" + gistId, {
        method: "PATCH",
        headers: { ...gistHeaders(token), "Content-Type": "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({ files: { [filename]: { content: contentStr } } }),
      });
      if (retry.ok) {
        const d = await retry.json().catch(() => ({}));
        await updateSettings({ gistSyncId: gistId, gistSyncLastUploadAt: new Date().toISOString(), gistSyncLastError: "" }).catch(() => {});
        g.__gistSyncLastHash = contentStr;
        return { ok: true, gistId, htmlUrl: d.html_url || remote?.html_url || "" };
      }
      const t2 = await retry.text().catch(() => "");
      throw new Error("GitHub Gist API 409: " + t2.slice(0, 300) + " (conflict; last-write-wins retry failed - clear gistSyncId for a fresh gist)");
    }
    throw new Error("GitHub Gist API " + res.status + ": " + text.slice(0, 300));
  }
  const data = await res.json();
  const newGistId = data.id || gistId;
  try {
    await updateSettings({
      gistSyncId: newGistId,
      gistSyncLastUploadAt: new Date().toISOString(),
      gistSyncLastError: "",
    });
  } catch (err) {
    throw new Error("Gist " + newGistId + " created but failed to save locally: " + (err?.message || err));
  }
  g.__gistSyncLastHash = contentStr;
  return { ok: true, gistId: newGistId, htmlUrl: data.html_url || "" };
}

function preserveLocalSyncSettings(remotePayload, localSettings) {
  const preferred = localSettings.gistSyncFilename || "9router-config.json";
  return {
    ...(remotePayload?.settings || {}),
    gistSyncToken: localSettings.gistSyncToken || "",
    gistSyncId: localSettings.gistSyncId || "",
    gistSyncAutoUploadEnabled: localSettings.gistSyncAutoUploadEnabled === true,
    gistSyncAutoDownloadEnabled: localSettings.gistSyncAutoDownloadEnabled === true,
    gistSyncFilename: preferred,
    gistSyncIntervalMinutes: normalizeGistIntervalMinutes(localSettings.gistSyncIntervalMinutes),
    gistSyncPassword: String(localSettings.gistSyncPassword || ""),
    gistSyncLastUploadAt: localSettings.gistSyncLastUploadAt || "",
    gistSyncLastDownloadAt: localSettings.gistSyncLastDownloadAt || "",
    gistSyncLastError: "",
  };
}

async function readRemotePayload(settings) {
  const token = (settings.gistSyncToken || "").trim();
  let gistId = (settings.gistSyncId || "").trim();
  if (!token) throw new Error("GitHub token (gistSyncToken) is not configured");
  if (!gistId) {
    gistId = await findReusableGistId(token, settings.gistSyncFilename || "9router-config.json");
    if (gistId) await updateSettings({ gistSyncId: gistId }).catch(() => {}); // ponytail: persist discovered id; restore still works if write fails
  }
  if (!gistId) throw new Error("Gist id is not configured and no matching gist was found");
  const data = await getGist(token, gistId);
  const files = data.files || {};
  const preferred = settings.gistSyncFilename || "9router-config.json";
  const name = files[preferred] ? preferred : Object.keys(files)[0];
  if (!name || !files[name]?.content) throw new Error("Gist has no readable config file");
  const file = files[name];
  if (file.truncated) throw new Error("Gist file is truncated; use a smaller backup or restore manually");
  const raw = decryptBackup(file.content, settings.gistSyncPassword || "");
  return { payload: JSON.parse(raw), file: name, contentStr: file.content, gistId };
}

export async function restoreConfigFromGist(opts = {}) {
  const settings = opts.settings || (await getSettings());
  const { payload, file, contentStr, gistId } = await readRemotePayload(settings);
  // Unchanged since the last download/upload: stamp the tick and skip the wipe.
  if (contentStr === g.__gistSyncLastHash) {
    await updateSettings({ gistSyncId: gistId || settings.gistSyncId || "", gistSyncLastDownloadAt: new Date().toISOString(), gistSyncLastError: "" });
    return { ok: true, skipped: true, file, gistId: gistId || settings.gistSyncId || "" };
  }
  payload.settings = preserveLocalSyncSettings(payload, { ...settings, gistSyncId: gistId || settings.gistSyncId || "" });
  await importDb(payload);
  g.__gistSyncLastHash = contentStr;
  await updateSettings({ gistSyncId: gistId || settings.gistSyncId || "", gistSyncLastDownloadAt: new Date().toISOString(), gistSyncLastError: "" });
  try {
    applyOutboundProxyEnv(await getSettings());
  } catch (err) {
    console.warn("[GistSync] post-restore proxy env failed:", err?.message);
  }
  return { ok: true, file, gistId: gistId || settings.gistSyncId || "" };
}

// One 60s timer for the whole process.
async function gistTick() {
  if (globalThis.__gistSyncInFlight) return globalThis.__gistSyncInFlight;
  let settings;
  try {
    settings = await getSettings();
  } catch {
    return;
  }

  // Auto-download is a pure import: the gist copy replaces the local DB.
  // Mutual exclusion with auto-upload keeps this from ping-ponging.
  if (shouldDownloadNow(settings)) {
    try {
      const r = await restoreConfigFromGist({ settings });
      console.log("[GistSync] " + (r.skipped ? "download unchanged " : "downloaded+imported ") + r.file);
      settings = await getSettings(); // refresh after import
    } catch (error) {
      const message = String(error?.message || error).slice(0, 500);
      console.warn("[GistSync] download failed:", message);
      try { await updateSettings({ gistSyncLastError: message, gistSyncLastDownloadAt: new Date().toISOString() }); } catch { /* best effort */ }
      settings = await getSettings().catch(() => settings);
    }
  }

  if (shouldUploadNow(settings)) {
    try {
      const r = await syncConfigToGist({ settings });
      console.log("[GistSync] " + (r.skipped ? "unchanged, skipped gist " : "synced gist ") + r.gistId);
    } catch (error) {
      const message = String(error?.message || error).slice(0, 500);
      console.warn("[GistSync] upload failed:", message);
      try { await updateSettings({ gistSyncLastError: message, gistSyncLastUploadAt: new Date().toISOString() }); } catch { /* best effort */ }
    }
  }
}

export function startGistSyncScheduler() {
  if (globalThis.__gistSyncTimer) return;
  console.log("[GistSync] scheduler started");
  globalThis.__gistSyncTimer = setInterval(() => {
    gistTick().catch(() => {});
  }, TICK_MS);
  if (globalThis.__gistSyncTimer.unref) globalThis.__gistSyncTimer.unref();
  // First sync shortly after boot instead of after a full interval.
  const kickoff = setTimeout(() => gistTick().catch(() => {}), 5_000);
  if (kickoff.unref) kickoff.unref();
}

export const __test__ = { gistTick, sanitizeForGist, findReusableGistId, encryptBackup, decryptBackup, isEncryptedBackup, preserveLocalSyncSettings };
