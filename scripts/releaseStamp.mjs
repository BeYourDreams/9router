// The console title of 9router.exe is owned by whichever process started it;
// update-and-start.mjs runs in that same console (stdio: inherit), so it can set
// the title at startup and again after a hot update. Both values come from
// .releases/.current + .updated-at so a fresh process can recover them offline.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const STAMP = ".updated-at";
const MARKER = ".current";
const SECOND = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;

const pad = (n) => String(n).padStart(2, "0");

export function formatStamp(date = new Date()) {
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate())
    + " " + pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
}

// Old installs have no sidecar: the marker's mtime is when that version was set.
export function releaseStamp(releasesDir) {
  const marker = join(releasesDir, MARKER);
  let tag = "";
  try { tag = readFileSync(marker, "utf8").trim(); } catch {}
  let updatedAt = "";
  try {
    const stored = readFileSync(join(releasesDir, STAMP), "utf8").trim();
    if (SECOND.test(stored)) updatedAt = stored;
  } catch {}
  if (!updatedAt) {
    try { updatedAt = formatStamp(new Date(statSync(marker).mtimeMs)); } catch {}
  }
  return { tag, updatedAt };
}

// Only a real version switch gets a fresh stamp; re-applying the same release
// (declined/failed update) keeps the time it was first installed.
// Call BEFORE overwriting .current so the old marker is still readable.
export function writeReleaseStamp(releasesDir, tag) {
  const stampPath = join(releasesDir, STAMP);
  const markerPath = join(releasesDir, MARKER);
  if (existsSync(markerPath)) {
    try {
      if (readFileSync(markerPath, "utf8").trim() === tag) return; // same version: keep the old stamp
    } catch {}
  }
  writeFileSync(stampPath, formatStamp() + "\n");
}

// Windows: process.title maps to the console title (shared with the exe parent).
// Other platforms have no exe console; keep the title untouched there.
export function setExeTitle(releasesDir, tag) {
  if (process.platform !== "win32") return "";
  const { tag: currentTag, updatedAt } = releaseStamp(releasesDir);
  const version = tag || currentTag;
  if (!version) return "";
  const title = "9Router " + version + (updatedAt ? " | updated " + updatedAt : "");
  process.title = title;
  return title;
}
