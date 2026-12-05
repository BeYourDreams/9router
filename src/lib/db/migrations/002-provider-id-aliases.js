// Remap legacy provider-id aliases to canonical IDs (idempotent).
const REMAP = {
  agnescn: "agnes-cn",
  internai: "shusheng",
};

export default {
  version: 2,
  name: "provider-id-aliases",
  up(db) {
    for (const [from, to] of Object.entries(REMAP)) {
      db.run(`UPDATE providerConnections SET provider = ? WHERE provider = ?`, [to, from]);
    }
  },
};
