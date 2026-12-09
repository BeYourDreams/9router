import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync('D:/AI/9router/src/lib/gistSync.js', 'utf8');

function extract(name) {
  const re = new RegExp(`export function ${name}\\([\\s\\S]*?\\n\\}`, 'm');
  const m = src.match(re);
  if (!m) throw new Error('missing ' + name);
  return m[0].replace('export function', 'function');
}
function extractConst(name) {
  const re = new RegExp(`(const ${name}[^;]*;)\\n`);
  const m = src.match(re);
  if (!m) throw new Error('missing ' + name);
  return m[1];
}

const code = `
${extractConst('ENC_PREFIX')}
${extract('normalizeGistIntervalMinutes')}

function gistIntervalMs(settings) {
  return normalizeGistIntervalMinutes(settings?.gistSyncIntervalMinutes) * 60_000;
}
function lastAt(settings, field) {
  const v = settings?.[field] || settings?.gistSyncLastAt || "";
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : NaN;
}
${extract('shouldUploadNow')}
${extract('shouldDownloadNow')}

function sanitizeForGist(payload) {
  const settings = { ...(payload.settings || {}), gistSyncToken: "" };
  delete settings.gistSyncLastAt;
  delete settings.gistSyncLastUploadAt;
  delete settings.gistSyncLastDownloadAt;
  delete settings.gistSyncLastError;
  delete settings.gistSyncPassword;
  return { ...payload, settings };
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

export { normalizeGistIntervalMinutes, shouldUploadNow, shouldDownloadNow, sanitizeForGist, preserveLocalSyncSettings };
`;

const modUrl = 'data:text/javascript,' + encodeURIComponent(code);
const m = await import(modUrl);

assert.equal(m.normalizeGistIntervalMinutes(5), 5);
assert.equal(m.normalizeGistIntervalMinutes(0), 1);
assert.equal(m.normalizeGistIntervalMinutes(99999), 1440);
assert.equal(m.normalizeGistIntervalMinutes(undefined), 10);

const now = Date.parse('2026-01-01T00:10:00Z');
const base = { gistSyncToken: 'tok', gistSyncId: 'gid', gistSyncIntervalMinutes: 10 };

assert.equal(m.shouldUploadNow({ ...base, gistSyncAutoUploadEnabled: true, gistSyncLastUploadAt: '2026-01-01T00:00:00Z' }, now), true);
assert.equal(m.shouldUploadNow({ ...base, gistSyncAutoUploadEnabled: true, gistSyncLastUploadAt: '2026-01-01T00:05:00Z' }, now), false);
assert.equal(m.shouldUploadNow({ ...base, gistSyncAutoUploadEnabled: false }, now), false);
assert.equal(m.shouldUploadNow({ ...base, gistSyncAutoUploadEnabled: true, gistSyncToken: '' }, now), false);
assert.equal(m.shouldUploadNow({ ...base, gistSyncEnabled: true, gistSyncLastAt: '2026-01-01T00:00:00Z' }, now), true);
assert.equal(m.shouldUploadNow({ ...base, gistSyncEnabled: true, gistSyncAutoUploadEnabled: false }, now), false);

assert.equal(m.shouldDownloadNow({ ...base, gistSyncAutoDownloadEnabled: true, gistSyncLastDownloadAt: '2026-01-01T00:00:00Z' }, now), true);
assert.equal(m.shouldDownloadNow({ ...base, gistSyncAutoDownloadEnabled: true, gistSyncLastDownloadAt: '2026-01-01T00:05:00Z' }, now), false);
assert.equal(m.shouldDownloadNow({ ...base, gistSyncAutoDownloadEnabled: true, gistSyncId: '' }, now), false);
assert.equal(m.shouldDownloadNow({ ...base, gistSyncAutoDownloadEnabled: false }, now), false);

const sanitized = m.sanitizeForGist({ settings: { gistSyncToken: 'secret', gistSyncPassword: 'pw', gistSyncLastUploadAt: 'x', gistSyncLastDownloadAt: 'y', gistSyncLastError: 'e', gistSyncLastAt: 'z', keep: 1 }, foo: 2 });
assert.equal(sanitized.settings.gistSyncToken, '');
assert.equal(sanitized.settings.gistSyncPassword, undefined);
assert.equal(sanitized.settings.gistSyncLastUploadAt, undefined);
assert.equal(sanitized.settings.gistSyncLastDownloadAt, undefined);
assert.equal(sanitized.settings.gistSyncLastAt, undefined);
assert.equal(sanitized.settings.keep, 1);
assert.equal(sanitized.foo, 2);

const merged = m.preserveLocalSyncSettings(
  { settings: { theme: 'dark', gistSyncToken: 'leaked', gistSyncId: 'remote', gistSyncAutoUploadEnabled: false } },
  { gistSyncToken: 'localTok', gistSyncId: 'localId', gistSyncAutoUploadEnabled: true, gistSyncAutoDownloadEnabled: true, gistSyncFilename: 'f.json', gistSyncIntervalMinutes: 5, gistSyncPassword: 'pw', gistSyncLastUploadAt: 'u', gistSyncLastDownloadAt: 'd' }
);
assert.equal(merged.theme, 'dark');
assert.equal(merged.gistSyncToken, 'localTok');
assert.equal(merged.gistSyncId, 'localId');
assert.equal(merged.gistSyncAutoUploadEnabled, true);
assert.equal(merged.gistSyncAutoDownloadEnabled, true);
assert.equal(merged.gistSyncPassword, 'pw');
assert.equal(merged.gistSyncLastUploadAt, 'u');


// --- settingsRepo: auto-upload / auto-download mutual exclusion (二选一) ---
// settingsRepo pulls in the @/ -aliased db layer, which plain node cannot
// import, so slice the pure parts out of the source (same idea as above).
const repoSrc = fs.readFileSync('D:/AI/9router/src/lib/db/repos/settingsRepo.js', 'utf8');
function sliceBlock(source, startPrefix, endLine) {
  const lines = source.split(String.fromCharCode(10));
  const start = lines.findIndex(function (l) { return l.startsWith(startPrefix); });
  if (start < 0) throw new Error('missing ' + startPrefix);
  let end = start;
  while (lines[end] !== endLine) {
    end++;
    if (end >= lines.length) throw new Error('unterminated ' + startPrefix);
  }
  return lines.slice(start, end + 1).join(String.fromCharCode(10));
}
function repoLine(prefix) {
  const hit = repoSrc.split(String.fromCharCode(10)).find(function (l) { return l.startsWith(prefix); });
  if (!hit) throw new Error('missing ' + prefix);
  return hit;
}
const repoCode = [
  repoLine('const DEFAULT_MITM_ROUTER_BASE'),
  repoLine('const DEFAULT_HEADROOM_URL'),
  sliceBlock(repoSrc, 'const DEFAULT_SETTINGS = {', '};'),
  repoLine('const OBSERVABILITY_MAX_JSON_SIZE_KB_LIMIT'),
  repoLine('const REQUEST_PACE_SECONDS_LIMIT'),
  sliceBlock(repoSrc, 'export function normalizeObservabilityMaxJsonSize', '}'),
  sliceBlock(repoSrc, 'export function normalizeRequestPaceSeconds', '}'),
  sliceBlock(repoSrc, 'export function mergeWithDefaults', '}').replace('export function', 'function'),
  'export { mergeWithDefaults };',
].join(String.fromCharCode(10));
const repoMod = await import('data:text/javascript,' + encodeURIComponent(repoCode));
const bothOn = repoMod.mergeWithDefaults({ gistSyncAutoUploadEnabled: true, gistSyncAutoDownloadEnabled: true });
assert.equal(bothOn.gistSyncAutoUploadEnabled, true);
assert.equal(bothOn.gistSyncAutoDownloadEnabled, false, 'both-on must coerce to upload-only');
assert.equal(repoMod.mergeWithDefaults({ gistSyncAutoUploadEnabled: true }).gistSyncAutoDownloadEnabled, false);
assert.equal(repoMod.mergeWithDefaults({ gistSyncAutoDownloadEnabled: true }).gistSyncAutoUploadEnabled, false);
assert.equal(repoMod.mergeWithDefaults({ gistSyncEnabled: true, gistSyncAutoDownloadEnabled: true }).gistSyncAutoDownloadEnabled, false);

console.log('ok');
