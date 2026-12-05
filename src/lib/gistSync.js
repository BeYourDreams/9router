import { exportDb } from "@/lib/db/index.js";
import { getSettings, updateSettings } from "@/lib/db/repos/settingsRepo.js";

const GIST_API = "https://api.github.com/gists";

export async function syncConfigToGist(opts = {}) {
  const settings = opts.settings || (await getSettings());
  const token = (settings.gistSyncToken || "").trim();
  if (!token) {
    throw new Error("GitHub token (gistSyncToken) is not configured");
  }
  const filename = settings.gistSyncFilename || "9router-config.json";
  const payload = await exportDb();
  const contentStr = JSON.stringify(payload, null, 2);

  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: "Bearer " + token,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
    "User-Agent": "9Router-GistSync",
  };

  let gistId = (settings.gistSyncId || "").trim();
  let res;
  if (gistId) {
    res = await fetch(GIST_API + "/" + gistId, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        files: { [filename]: { content: contentStr } },
      }),
    });
  } else {
    res = await fetch(GIST_API, {
      method: "POST",
      headers,
      body: JSON.stringify({
        description: "9Router config backup (auto-sync)",
        public: false,
        files: { [filename]: { content: contentStr } },
      }),
    });
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error("GitHub Gist API " + res.status + ": " + text.slice(0, 300));
  }
  const data = await res.json();
  const newGistId = data.id || gistId;
  const htmlUrl = data.html_url || "";
  await updateSettings({
    gistSyncId: newGistId,
    gistSyncLastAt: new Date().toISOString(),
    gistSyncLastError: "",
  });
  return { ok: true, gistId: newGistId, htmlUrl };
}
