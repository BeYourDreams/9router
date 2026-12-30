#!/usr/bin/env node
// Windows bundle builder: double-click 9router.exe on a machine with no Node, npm or git.
//
//   node packaging/build-exe.mjs
//   node packaging/build-exe.mjs --app-dir .next-sandbox/standalone --tag v0.0.0-test --no-zip --no-bun
//   node packaging/build-exe.mjs --slim --app-dir .next-sandbox/standalone   # tiny exe, downloads node+bun on first run
//
// Layout produced in --out (default product/9router-win-x64, already gitignored):
//   9router.exe                  launcher (Node SEA or slim C# bootstrapper)
//   runtime/node.exe             runs the app (a SEA cannot load app files from disk)
//   runtime/bun.exe              OpenCode free-lane sidecar (OPENCODE_BUN_BIN)
//   runtime/mihomo.exe           Clash proxy core (NINEROUTER_MIHOMO_BIN)
//   scripts/update-and-start.mjs download + sha256 + extract + start + background update
//   .releases/<tag>/             one pre-extracted release, so the first start is offline
//   .releases/.current           release to serve; a newer GitHub tag replaces it in background
//   9router.config.json          version / autoUpdate / updateCheckIntervalMinutes (hot reloaded)
//
// Everything lives under packaging/ on purpose: scripts/ is a BUILD_INPUT, so a new
// file there would mark the running production build stale.
//
// ponytail: no archive dependency — Node's own postject injects the SEA blob, PowerShell's
// ZipFile handles zip creation/extraction. Ceiling: Windows + PowerShell only.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatStamp } from "../scripts/releaseStamp.mjs";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const MIRROR_PREFIXES = [
  "https://gh-proxy.com/https://github.com/",
  "https://ghproxy.net/https://github.com/",
  "https://github.com/",
];
// Same mirror order as scripts/update-and-start.mjs: direct github.com times out where it is blocked.
const MIHOMO_VERSION = readFileSync(new URL("../src/lib/network/clashCore.js", import.meta.url), "utf8")
  .match(/const MIHOMO_VERSION = "([^"]+)"/)?.[1] || "1.19.35";
const MIHOMO_BASES = MIRROR_PREFIXES.map((prefix) =>
  prefix + "MetaCubeX/mihomo/releases/download/v" + MIHOMO_VERSION + "/");
const BUN_BASES = MIRROR_PREFIXES.map((prefix) =>
  prefix + "oven-sh/bun/releases/latest/download/");

// Launcher files that must stay in sync with 9router.exe on self-update.
const LAUNCHER_SCRIPTS = ["update-and-start.mjs", "releaseStamp.mjs", "launcher-swap.mjs", "appConfig.cjs"];

function parseArgs(argv) {
  const out = { appDir: ".next/standalone", out: "product/9router-win-x64", tag: "", zip: true, bun: true, bunPath: "", mihomo: true, mihomoPath: "", slim: false, nodeVersion: "", prebaked: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-zip") out.zip = false;
    else if (arg === "--no-bun") out.bun = false;
    else if (arg === "--no-mihomo") out.mihomo = false;
    else if (arg === "--mihomo") out.mihomoPath = argv[++i];
    else if (arg === "--slim") out.slim = true;
    else if (arg === "--prebaked") out.prebaked = true;
    else if (arg === "--app-dir") out.appDir = argv[++i];
    else if (arg === "--out") out.out = argv[++i];
    else if (arg === "--tag") out.tag = argv[++i];
    else if (arg === "--bun") out.bunPath = argv[++i];
    else if (arg === "--node-version") out.nodeVersion = argv[++i];
    else throw new Error("Unknown argument: " + arg);
  }
  return out;
}

function run(command, args, options = {}) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: "inherit", windowsHide: true, ...options });
    child.once("error", fail);
    child.once("exit", (code) => (code === 0 ? done() : fail(new Error(command + " exited " + code))));
  });
}

async function download(url, destination) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
  const out = createWriteStream(destination);
  const finished = once(out, "finish");
  for await (const chunk of response.body) {
    if (!out.write(chunk)) await once(out, "drain");
  }
  out.end();
  await finished;
}

function powershell(command) {
  return run("powershell", ["-NoProfile", "-NonInteractive", "-Command", command]);
}

// CreateFromDirectory(..., false) puts the bundle contents at the zip root, matching
// the layout scripts/update-and-start.mjs expects after tar -xf <asset> -C <bundleDir>.
function zipDirectory(sourceDir, destination) {
  return powershell(
    "Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
    "[System.IO.Compression.ZipFile]::CreateFromDirectory('" + sourceDir + "','" + destination + "'," +
    "[System.IO.Compression.CompressionLevel]::Optimal,$false)",
  );
}

function extractZip(zip, destination) {
  // 2-arg .NET overload works on both PS 5.1 and pwsh 7 (Expand-Archive's 3-arg
  // ZipFileExtensions call breaks on the pwsh 7 runner). Destination must not exist.
  return powershell(
    "Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
    "[System.IO.Compression.ZipFile]::ExtractToDirectory('" + zip + "','" + destination + "')",
  );
}

function writeSha256(archive) {
  const checksum = createHash("sha256").update(readFileSync(archive)).digest("hex");
  writeFileSync(archive + ".sha256", checksum + "  " + basename(archive) + "\n");
}

/**
 * Turbopack's standalone output keeps serverExternalPackages aliases as symlinks
 * under <distDir>/node_modules. Windows tar/bsdtar turns them into reparse points
 * whose target cannot be read, and cpSync would need Windows symlink privileges.
 * Replace every link with a real copy of its target (broken links are dropped) so
 * the recursive copy below stays a plain file copy. Same fix start-server applies
 * at runtime, but full-tree so it also covers a sandbox-named distDir.
 */
function materializeAliasLinks(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = resolve(dir, readlinkSync(entryPath));
      unlinkSync(entryPath);
      if (existsSync(target)) cpSync(target, entryPath, { recursive: true });
    } else if (entry.isDirectory()) {
      materializeAliasLinks(entryPath);
    }
  }
}

/** runtime/bun.exe: explicit --bun path, an existing file, or the official zip (cached). */
async function ensureBun(dest) {
  if (existsSync(dest)) {
    console.log("[exe] keeping existing " + dest);
    return;
  }
  if (!opts.bun) {
    console.warn("[exe] --no-bun: the bundle has no bun.exe (OPENCODE_BUN_BIN falls back to PATH)");
    return;
  }
  if (opts.bunPath) {
    copyFileSync(resolve(opts.bunPath), dest);
    console.log("[exe] bun from " + opts.bunPath);
    return;
  }
  const cacheDir = resolve(PROJECT_ROOT, "product", ".cache");
  const zip = join(cacheDir, "bun-windows-x64.zip");
  mkdirSync(cacheDir, { recursive: true });
  if (!existsSync(zip)) {
    let last;
    for (const base of BUN_BASES) {
      try {
        console.log("[exe] downloading bun-windows-x64.zip via " + new URL(base).host + "...");
        await download(base + "bun-windows-x64.zip", zip);
        last = null;
        break;
      } catch (error) {
        last = error;
        rmSync(zip, { force: true });
      }
    }
    if (last) throw new Error("cannot download bun (pass --bun <bun.exe> or --no-bun): " + last.message);
  }
  const unpacked = join(cacheDir, "bun");
  rmSync(unpacked, { recursive: true, force: true });
  await extractZip(zip, unpacked);
  const bun = join(unpacked, "bun-windows-x64", "bun.exe");
  if (!existsSync(bun)) {
    // layout guard: search, then fail loud instead of copying a missing path
    const found = readdirSync(unpacked, { recursive: true }).find((p) => String(p).endsWith("bun.exe"));
    if (!found) throw new Error("bun.exe not found inside " + zip);
    copyFileSync(join(unpacked, String(found)), dest);
  } else {
    copyFileSync(bun, dest);
  }
  console.log("[exe] bun downloaded");
}

/** runtime/mihomo.exe: explicit --mihomo path, an existing file, or the pinned upstream zip (cached). */
async function ensureMihomo(dest) {
  if (existsSync(dest)) {
    console.log("[exe] keeping existing " + dest);
    return;
  }
  if (!opts.mihomo) {
    console.warn("[exe] --no-mihomo: the bundle has no mihomo.exe (clashCore falls back to runtime download)");
    return;
  }
  if (opts.mihomoPath) {
    copyFileSync(resolve(opts.mihomoPath), dest);
    console.log("[exe] mihomo from " + opts.mihomoPath);
    return;
  }
  const cacheDir = resolve(PROJECT_ROOT, "product", ".cache");
  const zip = join(cacheDir, "mihomo-windows-amd64-v" + MIHOMO_VERSION + ".zip");
  mkdirSync(cacheDir, { recursive: true });
  if (!existsSync(zip)) {
    let last;
    for (const base of MIHOMO_BASES) {
      try {
        console.log("[exe] downloading mihomo-windows-amd64-v" + MIHOMO_VERSION + ".zip via " + new URL(base).host + "...");
        await download(base + "mihomo-windows-amd64-v" + MIHOMO_VERSION + ".zip", zip);
        last = null;
        break;
      } catch (error) {
        last = error;
        rmSync(zip, { force: true });
      }
    }
    if (last) throw new Error("cannot download mihomo (pass --mihomo <mihomo.exe> or --no-mihomo): " + last.message);
  }
  const unpacked = join(cacheDir, "mihomo");
  rmSync(unpacked, { recursive: true, force: true });
  await extractZip(zip, unpacked);
  const found = readdirSync(unpacked, { recursive: true })
    .map(String)
    .find((p) => /(?:^|[\/])mihomo(?:-windows-amd64)?.exe$/i.test(p));
  if (!found) throw new Error("mihomo.exe not found inside " + zip);
  const exe = join(unpacked, found);
  if (statSync(exe).size < 10_000_000) throw new Error("mihomo.exe too small inside " + zip);
  copyFileSync(exe, dest);
  console.log("[exe] mihomo downloaded");
}

/** 9router.exe: this Node binary + the launcher script injected as the SEA blob. */
async function buildSea(outExe) {
  const stage = join(outDir, ".sea");
  const blob = join(stage, "sea-prep.blob");
  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, "sea.json"), JSON.stringify({
    main: resolve(PROJECT_ROOT, "packaging", "launcher.cjs"),
    output: blob,
    disableExperimentalSEAWarning: true,
  }));
  await run(process.execPath, ["--experimental-sea-config", join(stage, "sea.json")]);
  copyFileSync(process.execPath, outExe);
  const postject = createRequire(import.meta.url).resolve("postject/dist/cli.js");
  await run(process.execPath, [postject, outExe, "NODE_SEA_BLOB", blob, "--sentinel-fuse", SEA_FUSE]);
  rmSync(stage, { recursive: true, force: true });
  console.log("[exe] " + outExe);
}

/** Slim 9router.exe: tiny C# bootstrapper; downloads node/bun on first run via mirrors. */
async function buildSlimExe(outExe) {
  const csc = findCsc();
  if (!csc) throw new Error("csc.exe not found (needs Windows .NET Framework). Install .NET Framework or use non-slim build.");
  const srcPath = resolve(PROJECT_ROOT, "packaging", "launcher.cs");
  let source = readFileSync(srcPath, "utf8");
  // ponytail: default to latest stable build. Override with --node-version (e.g. v22.14.0) or env NINEROUTER_NODE_CHANNEL.
  const nodeVersion = opts.nodeVersion || "latest";
  source = source.replace("__NODE_VERSION__", nodeVersion);
  source = source.replace("__BUN_VERSION__", ""); // "" => latest/download
  source = source.replace("__MIHOMO_VERSION__", MIHOMO_VERSION);
  // PE version resource: tag may be vX.Y.Z or vX.Y.Z.N; AssemblyVersion needs 4 numeric parts.
  const version = tag.replace(/^v/, "").split(".").slice(0, 4).concat(Array(4).fill("0")).slice(0, 4).map((n) => (/^\d+$/.test(n) ? n : "0")).join(".");
  source = source.replace(/__APP_TAG__/g, tag).replace(/__APP_VERSION__/g, version);
  const stage = join(outDir, ".slim");
  mkdirSync(stage, { recursive: true });
  const patched = join(stage, "launcher.cs");
  writeFileSync(patched, source);
  await run(csc, ["/nologo", "/optimize+", "/target:exe", "/out:" + outExe, "/r:System.IO.Compression.FileSystem.dll", "/r:System.IO.Compression.dll", patched]);
  rmSync(stage, { recursive: true, force: true });
  console.log("[exe] slim " + outExe + " (node " + nodeVersion + ", bun latest, mihomo " + MIHOMO_VERSION + ")");
}

function findCsc() {
  const win = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  for (const fw of ["Framework64", "Framework"]) {
    const base = join(win, "Microsoft.NET", fw);
    try {
      const vers = readdirSync(base).filter((n) => /^v\d/.test(n)).sort();
      for (let i = vers.length - 1; i >= 0; i--) {
        const p = join(base, vers[i], "csc.exe");
        if (existsSync(p)) return p;
      }
    } catch {}
  }
  return null;
}

const opts = parseArgs(process.argv.slice(2));
const appDir = resolve(PROJECT_ROOT, opts.appDir);
const outDir = resolve(PROJECT_ROOT, opts.out);
const tag = opts.tag || "v" + JSON.parse(readFileSync(join(PROJECT_ROOT, "package.json"), "utf8")).version;
const productDir = dirname(outDir);
const slim = opts.slim && !opts.prebaked;

if (process.platform !== "win32") throw new Error("the bundle is Windows-only");
if (!slim && !existsSync(join(appDir, "custom-server.js"))) {
  throw new Error("no standalone build at " + appDir + " — run: npm run build" + (opts.appDir.includes("sandbox") ? " -- --sandbox" : ""));
}

console.log("[exe] " + appDir + " -> " + outDir + " (release " + tag + ")");
mkdirSync(outDir, { recursive: true });

// 1. one pre-extracted release. Materialize the turbopack alias links first: the copy
//    must never create Windows symlinks (EPERM without developer mode).
const releasesDir = join(outDir, ".releases");
mkdirSync(releasesDir, { recursive: true });
if (slim) {
  // ponytail: slim package downloads node/bun AND the release on first run via mirrors.
  rmSync(releasesDir, { recursive: true, force: true });
  mkdirSync(releasesDir, { recursive: true });
  console.log("[exe] slim mode: no prebaked release (downloaded on first run)");
} else {
  materializeAliasLinks(appDir);
  const releaseDir = join(releasesDir, tag);
  rmSync(releaseDir, { recursive: true, force: true });
  cpSync(appDir, releaseDir, { recursive: true, dereference: true });
  writeFileSync(join(releasesDir, ".current"), tag + "\n");
  writeFileSync(join(releasesDir, ".updated-at"), formatStamp() + "\n");
}

// 2. launcher scripts + editable config (must sit one level below the bundle root)
mkdirSync(join(outDir, "scripts"), { recursive: true });
for (const name of LAUNCHER_SCRIPTS) {
  copyFileSync(join(PROJECT_ROOT, "scripts", name), join(outDir, "scripts", name));
}
// Beside the exe: the editable config (comments + defaults) and the template the
// launcher recreates it from if deleted.
copyFileSync(join(PROJECT_ROOT, "packaging", "9router.config.json"), join(outDir, "9router.config.json"));
copyFileSync(join(PROJECT_ROOT, "packaging", "9router.config.json"), join(outDir, "scripts", "9router.config.template.json"));
for (const name of ["enable-autostart.cmd", "disable-autostart.cmd"]) {
  const f = join(PROJECT_ROOT, "packaging", name);
  if (existsSync(f)) copyFileSync(f, join(outDir, name));
}

// 3. runtimes + exe
mkdirSync(join(outDir, "runtime"), { recursive: true });
if (opts.slim) {
  // ponytail: ship no node/bun/mihomo; the slim exe downloads them on first run via mirrors.
  console.log("[exe] slim mode: node/bun/mihomo will be downloaded on first run");
  await buildSlimExe(join(outDir, "9router.exe"));
} else {
  copyFileSync(process.execPath, join(outDir, "runtime", "node.exe"));
  await ensureBun(join(outDir, "runtime", "bun.exe"));
  await ensureMihomo(join(outDir, "runtime", "mihomo.exe"));
  await buildSea(join(outDir, "9router.exe"));
}

// 4. launcher self-update: one verified bundle with 9router.exe and its companion
//    scripts at the root, so the exe never drifts from update-and-start.mjs.
writeFileSync(join(outDir, ".launcher-version"), tag + "\n");
const launcherBundle = join(productDir, "9router-launcher-" + tag + ".zip");
rmSync(launcherBundle, { force: true });
await zipDirectory(outDir, launcherBundle);
writeSha256(launcherBundle);
console.log("[exe] launcher bundle " + launcherBundle);

// 5. full Windows bundle zip (same flat layout, for first-time download)
if (opts.zip) {
  const zipPath = outDir + ".zip";
  rmSync(zipPath, { force: true });
  console.log("[exe] zipping " + zipPath + " ...");
  await zipDirectory(outDir, zipPath);
  console.log("[exe] done: " + zipPath);
} else {
  console.log("[exe] done: " + outDir + "\\9router.exe");
}
