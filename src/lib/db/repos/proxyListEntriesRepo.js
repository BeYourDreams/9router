import { getAdapter } from "../driver.js";

function rowToEntry(row) {
  if (!row) return null;
  return {
    proxyUrl: row.proxyUrl,
    name: row.name || row.proxyUrl,
    sourceUrl: row.sourceUrl || "",
    latencyMs: row.latencyMs == null ? null : Number(row.latencyMs),
    alive: row.alive === 1 || row.alive === true,
    lastTestedAt: row.lastTestedAt || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** All entries, latency-sorted with alive entries first. */
export async function getProxyListEntries() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM proxyListEntries`);
  return rows.map(rowToEntry).sort((a, b) => {
    if (a.alive !== b.alive) return a.alive ? -1 : 1;
    return (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity);
  });
}

/** Alive entries under the configured latency ceiling, sorted fastest first. */
export async function getAliveProxyListEntries(maxLatencyMs = Infinity) {
  const entries = await getProxyListEntries();
  const ceiling = Number(maxLatencyMs);
  const maxMs = Number.isFinite(ceiling) && ceiling > 0 ? ceiling : Infinity;
  return entries.filter((e) => e.alive && Number.isFinite(e.latencyMs) && e.latencyMs < maxMs);
}

/**
 * Replace the full discovered entry set in one transaction.
 * entries: [{ proxyUrl, name, sourceUrl, latencyMs, alive, lastTestedAt }]
 */
export async function replaceProxyListEntries(entries) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  db.transaction(() => {
    db.run(`DELETE FROM proxyListEntries`);
    for (const e of entries || []) {
      if (!e?.proxyUrl) continue;
      db.run(
        `INSERT INTO proxyListEntries(proxyUrl, name, sourceUrl, latencyMs, alive, lastTestedAt, createdAt, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          e.proxyUrl,
          e.name || e.proxyUrl,
          e.sourceUrl || "",
          Number.isFinite(e.latencyMs) ? e.latencyMs : null,
          e.alive ? 1 : 0,
          e.lastTestedAt || now,
          now,
          now,
        ]
      );
    }
  });
  return await getProxyListEntries();
}

export async function clearProxyListEntries() {
  const db = await getAdapter();
  db.run(`DELETE FROM proxyListEntries`);
}
