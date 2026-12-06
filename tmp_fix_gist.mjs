import fs from 'fs';
const p = 'D:/AI/9router/src/shared/services/initializeApp.js';
let s = fs.readFileSync(p,'utf8');
const needle = '    .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));\n}';
if (s.includes(needle) && !s.includes('startGistSyncScheduler')) {
  s = s.replace(needle, '    .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));\n\n  startGistSyncScheduler();\n}');
  fs.writeFileSync(p,s,'utf8');
  console.log('done');
} else {
  console.log('skip');
}
