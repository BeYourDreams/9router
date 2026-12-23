// GitHub release body: fixed per-file role list at the top, then the last 10 commits.
import { execSync } from "node:child_process";

export function buildReleaseNotes(tag, commits = []) {
  const files = [
    [`9router-standalone-${tag}.tar.gz`, "Standalone bundle: the full app (source, runtime, node_modules) in one tarball."],
    [`9router-standalone-${tag}.tar.gz.sha256`, "SHA-256 checksum of the standalone tarball."],
    ["9router-win-x64.zip", "Windows bundle: the Windows app payload (node/bun bootstrap and app files)."],
    [`9router-launcher-${tag}.exe`, "Windows launcher executable: a small bootstrapper that downloads Node/Bun and the release on first run."],
    [`9router-launcher-${tag}.exe.sha256`, "SHA-256 checksum of the Windows launcher."],
  ];
  const lines = ["## Files", ""];
  for (const [name, role] of files) lines.push(`- \`${name}\` — ${role}`);
  lines.push("", "## Recent commits", "");
  for (const c of commits) lines.push(`- ${c}`);
  return lines.join("\n") + "\n";
}

function lastCommits(limit = 10) {
  try {
    return execSync(`git log -n ${limit} --oneline`, { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

if (process.argv[1] && process.argv[1].endsWith("release-notes.mjs")) {
  const tag = process.argv[2] || process.env.TAG || "";
  console.log(buildReleaseNotes(tag, lastCommits()));
}
