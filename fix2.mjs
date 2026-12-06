import fs from 'fs';
const p = './src/shared/services/initializeApp.js';
let s = fs.readFileSync(p,'utf8');
if (s.includes('startGistSyncScheduler')) { console.log('exists'); process.exit(0); }
const marker = '    .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));';
if (!s.includes(marker)) { console.log('no marker'); process.exit(0); }
s = s.replace(marker + '\n}', marker + '\n  startGistSyncScheduler();\n}');
fs.writeFileSync(p,s,'utf8');
console.log('done');
