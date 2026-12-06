import fs from 'fs';
const p = './src/shared/services/initializeApp.js';
let s = fs.readFileSync(p,'utf8');
const target = '    .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));\r\n}';
if (!s.includes(target)) {
  // try lf
  const t2 = target.replace(/\r\n/g,'\n');
  if (!s.includes(t2)) { console.log('no target'); process.exit(0); }
  s = s.replace(t2, t2.replace('\n}', '\n  startGistSyncScheduler();\n}'));
  fs.writeFileSync(p,s,'utf8');
  console.log('done lf');
  process.exit(0);
}
s = s.replace(target, '    .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));\r\n  startGistSyncScheduler();\r\n}');
fs.writeFileSync(p,s,'utf8');
console.log('done crlf');
