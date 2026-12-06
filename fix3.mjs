import fs from 'fs';
const p = './src/shared/services/initializeApp.js';
let s = fs.readFileSync(p,'utf8');
// Check if the call is already inside runHeavyStartup by looking for the specific context
const target = '    .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));\n}';
if (!s.includes(target)) {
  console.log('no target');
  process.exit(0);
}
s = s.replace(target, '    .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));\n  startGistSyncScheduler();\n}');
fs.writeFileSync(p,s,'utf8');
console.log('done');
