// Publish the Windows mihomo core as a GitHub release asset (not tracked in git).
// Usage: GITHUB_TOKEN=... node --use-system-ca scripts/publish-mihomo-asset.mjs <tag> <local-mihomo.exe>
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import undici from "undici";
const { fetch } = undici;

const TAG = process.argv[2];
const LOCAL = process.argv[3] ? resolve(process.argv[3]) : "";
if (!TAG || !LOCAL) throw new Error("usage: node scripts/publish-mihomo-asset.mjs <tag> <local-mihomo.exe>");
const TOKEN = process.env.GITHUB_TOKEN || "";
if (!TOKEN) throw new Error("GITHUB_TOKEN is required");
const REPO = process.env.NINEROUTER_MIHOMO_REPO || "BeYourDreams/9router";
const ASSET = "mihomo-windows-amd64.exe";
if (!existsSync(LOCAL) || statSync(LOCAL).size < 10_000_000) throw new Error("invalid local mihomo.exe: " + LOCAL);

const buf = readFileSync(LOCAL);
const sha = createHash("sha256").update(buf).digest("hex");
const shaPath = LOCAL + ".sha256";
writeFileSync(shaPath, sha + "  " + ASSET + "\n");

// Resolve the release id first: /releases/tags/:tag/assets?name= returns 400 on uploads.github.com.
const relRes = await fetch("https://api.github.com/repos/" + REPO + "/releases/tags/" + encodeURIComponent(TAG), {
  headers: { Authorization: "Bearer " + TOKEN, Accept: "application/vnd.github+json", "User-Agent": "9router-release-asset" },
  signal: AbortSignal.timeout(30000),
});
if (!relRes.ok) throw new Error("release lookup failed: " + relRes.status + " " + await relRes.text());
const releaseId = (await relRes.json()).id;

for (const [name, path] of [[ASSET, LOCAL], [ASSET + ".sha256", shaPath]]) {
  const url = "https://uploads.github.com/repos/" + REPO + "/releases/" + releaseId + "/assets?name=" + encodeURIComponent(name);
  const out = execFileSync("curl", [
    "-fLsS", "--ssl-no-revoke", "--max-time", "180",
    "-X", "POST",
    "-H", "Authorization: Bearer " + TOKEN,
    "-H", "Accept: application/vnd.github+json",
    "-H", "Content-Type: application/octet-stream",
    "-H", "User-Agent: 9router-release-asset",
    "--data-binary", "@" + path,
    url,
  ], { encoding: "utf8" });
  console.log("[mihomo-asset] uploaded " + name + " (" + (JSON.parse(out).state || "ok") + ") sha256=" + sha.slice(0, 12));
}
