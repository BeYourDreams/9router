#!/usr/bin/env node
// Pull source, download the CI-built standalone artifact, verify sha256, then start it.
// ponytail: no archive library; Windows 10+ and Linux CI already ship tar. Never stops port 20128.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { setExeTitle, writeReleaseStamp } from './releaseStamp.mjs';
import { readConfig, updateIntervalMinutes } from './appConfig.cjs';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

// Windows: Node trusts only its bundled roots, so a corporate root CA that lives in the
// OS store makes every GitHub fetch fail ("unable to verify the first certificate") and
// the update check silently keeps the old release. Merge the system store in at startup.
if (process.platform === 'win32' && typeof getCACertificates === 'function') {
  try { setDefaultCACertificates([...getCACertificates('default'), ...getCACertificates('system')]); } catch {}
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(process.env.NINEROUTER_PROJECT_ROOT || resolve(SCRIPT_DIR, '..'));
const PRODUCTION_PORT = 20128;
// Default matches cli/cli.js and Next standalone server.js (0.0.0.0 = all interfaces).
// Set HOSTNAME / NINEROUTER_HOST to 127.0.0.1 for local-only binding.
const DEFAULT_HOST = '0.0.0.0';

const assetName = (tag) => '9router-standalone-' + tag + '.tar.gz';

function parseArgs(argv) {
  const out = { tag: '', port: '', repo: '', check: false, selfCheck: false, skipPull: false, backgroundUpdate: false, updateOnly: false, direct: false, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') out.check = true;
    else if (arg === '--self-check') out.selfCheck = true;
    else if (arg === '--skip-pull') out.skipPull = true;
    else if (arg === '--background-update') out.backgroundUpdate = true;
    else if (arg === '--update-only') out.updateOnly = true;
    else if (arg === '--direct') out.direct = true;
    else if (arg === '--yes' || arg === '-y') out.yes = true;
    else if (arg === '--no-browser') {} // accepted for compat; browser open is owned by the exe launcher
    else if (arg === '--tag' || arg === '--port' || arg === '--repo') {
      const value = argv[++i];
      if (!value) throw new Error(arg + ' needs a value');
      out[arg.slice(2)] = value;
    } else if (arg.startsWith('--tag=')) out.tag = arg.slice(6);
    else if (arg.startsWith('--port=')) out.port = arg.slice(7);
    else if (arg.startsWith('--repo=')) out.repo = arg.slice(7);
    else throw new Error('Unknown argument: ' + arg);
  }
  return out;
}

function portNumber(value) {
  const n = Number.parseInt(value || '', 10);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0;
}

function repoFromRemote() {
  // origin first: only our own remote publishes the standalone artifact (see
  // .github/workflows/standalone-release.yml); upstream releases have no assets.
  for (const remote of ['origin', 'upstream']) {
    const result = spawnSync('git', ['remote', 'get-url', remote], { cwd: PROJECT_ROOT, encoding: 'utf8', windowsHide: true });
    if (result.status !== 0) continue;
    const match = result.stdout.trim().match(/(?:github\.com[:/])([^/]+)\/([^/.]+?)(?:\.git)?\/?$/);
    if (match) return match[1] + '/' + match[2];
  }
  return 'BeYourDreams/9router';
}

function git(args, cwd) {
  // windowsHide: a console app spawned from the detached updater would open its
  // own console window; the user asked for a silent background upgrade.
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error('git ' + args.join(' ') + ' failed' + (detail ? ':\n' + detail : ''));
  }
  return result.stdout.trim();
}

function run(command, args, options) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: 'inherit', windowsHide: true, ...options });
    child.once('error', fail);
    child.once('exit', (code, signal) => {
      if (code === 0) done();
      else fail(new Error(command + ' exited ' + (signal || code)));
    });
  });
}

function probePort(port, host) {
  return new Promise((done) => {
    const socket = connect({ port, host });
    const finish = (occupied) => { socket.destroy(); done(occupied); };
    socket.setTimeout(700);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function portOccupied(port) {
  const results = await Promise.all([probePort(port, '127.0.0.1'), probePort(port, '::1')]);
  return results.some(Boolean);
}

function authHeaders(kind) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const headers = { Accept: kind === 'api' ? 'application/vnd.github+json' : 'application/octet-stream' };
  if (token && !process.env.NINEROUTER_UPDATE_NO_TOKEN) headers.Authorization = 'Bearer ' + token;
  return headers;
}

async function latestRelease(opts) {
  if (opts.tag) return { tag: opts.tag, assets: [] };
  const response = await fetch(opts.apiUrl, { headers: authHeaders('api') });
  if (!response.ok) throw new Error('GitHub releases API returned ' + response.status);
  const data = await response.json();
  if (!data.tag_name) throw new Error('Latest GitHub release has no tag_name');
  return { tag: data.tag_name, assets: Array.isArray(data.assets) ? data.assets : [] };
}

let launcherSwapScheduled = false;

// 9router.exe is locked while it runs, so the replacement is downloaded here and
// a detached helper swaps it after the launcher exits, then starts the new exe.
async function scheduleLauncherUpdate(release, opts) {
  if (launcherSwapScheduled || process.platform !== 'win32') return;
  // Only the exe launcher knows its own PID; a manual `node update-and-start.mjs` must
  // never kill its shell or swap an exe it did not start.
  const launcherPid = Number(process.env.NINEROUTER_LAUNCHER_PID) || 0;
  if (!launcherPid) return;
  const tag = release.tag || '';
  if (!/^v\d+\.\d+\.\d+(\.\d+)?$/.test(tag)) return;
  const exePath = join(opts.projectRoot, '9router.exe');
  if (!existsSync(exePath)) return;
  let current = '';
  try { current = readFileSync(join(dirname(exePath), '.launcher-version'), 'utf8').trim(); } catch {}
  if (current === tag || current.startsWith('dev-')) return;
  // Full launcher bundle (9router.exe + companion scripts), not just the exe:
  // otherwise the new exe runs an old update-and-start.mjs forever.
  const wanted = '9router-launcher-' + tag + '.zip';
  const asset = (release.assets || []).find((item) => item.name === wanted);
  if (!asset) return;
  const stagingDir = join(dirname(exePath), '.launcher-updates');
  mkdirSync(stagingDir, { recursive: true });
  const staged = join(stagingDir, wanted);
  const checksum = staged + '.sha256';
  let last = null;
  for (const base of releaseBases(opts)) {
    try {
      await download(base + '/' + encodeURIComponent(tag) + '/' + encodeURIComponent(wanted), staged, 'asset');
      await download(base + '/' + encodeURIComponent(tag) + '/' + encodeURIComponent(wanted + '.sha256'), checksum, 'asset');
      verifyChecksum(staged, checksum, wanted);
      last = null;
      break;
    } catch (error) { last = error; }
  }
  if (last) {
    console.warn('[9router] launcher update skipped: ' + last.message);
    return;
  }
  const bundleDir = join(stagingDir, 'bundle-' + tag);
  rmSync(bundleDir, { recursive: true, force: true });
  mkdirSync(bundleDir, { recursive: true });
  try {
    await run('tar', ['-xf', basename(staged), '-C', relative(dirname(staged), bundleDir)], { cwd: dirname(staged) });
  } catch (error) {
    console.warn('[9router] launcher bundle extract failed: ' + error.message);
    return;
  }
  if (!existsSync(join(bundleDir, '9router.exe')) || !existsSync(join(bundleDir, 'scripts', 'update-and-start.mjs'))) {
    console.warn('[9router] launcher bundle is missing 9router.exe or scripts/update-and-start.mjs');
    return;
  }
  const internal = new Set(['--background-update', '--skip-pull', '--update-only', '--check', '--self-check']);
  const relaunchArgs = process.argv.slice(2).filter((a) => !internal.has(a));
  if (!relaunchArgs.includes('--no-browser')) relaunchArgs.push('--no-browser');
  const helperArgs = [
    join(SCRIPT_DIR, 'launcher-swap.mjs'), '--wait-pid', String(launcherPid),
    '--exe', exePath, '--bundle', bundleDir, '--version', tag, '--args', JSON.stringify(relaunchArgs),
  ];
  if (process.env.NINEROUTER_LAUNCHER_NO_RELAUNCH === '1') helperArgs.push('--no-relaunch');
  const helper = spawn(process.execPath, helperArgs, { cwd: dirname(exePath), detached: true, stdio: 'ignore', windowsHide: true });
  childUnref(helper);
  launcherSwapScheduled = true;
  console.log('[9router] launcher update staged: ' + tag + ' (applies after this session exits)');
}

function childUnref(child) { if (child && typeof child.unref === 'function') child.unref(); }

async function download(url, destination, kind) {
  const response = await fetch(url, { headers: authHeaders(kind) });
  if (!response.ok) throw new Error('Download failed (' + response.status + '): ' + url);
  const total = Number(response.headers.get('content-length')) || 0;
  const out = createWriteStream(destination);
  const finished = once(out, 'finish');
  let seen = 0;
  try {
    for await (const chunk of response.body) {
      seen += chunk.length;
      if (!out.write(chunk)) await once(out, 'drain');
      if (seen % (10 * 1024 * 1024) < chunk.length) {
        console.log('[9router] downloaded ' + (seen / 1048576).toFixed(0) + ' / ' + (total ? (total / 1048576).toFixed(0) : '?') + ' MB');
      }
    }
    out.end();
    await finished;
  } catch (error) {
    out.destroy();
    throw error;
  }
}

function verifyChecksum(archive, checksumFile, expectedAsset) {
  const fields = readFileSync(checksumFile, 'utf8').trim().split(/\s+/);
  const expected = (fields[0] || '').toLowerCase();
  const actual = createHash('sha256').update(readFileSync(archive)).digest('hex');
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('Bad checksum file');
  if ((fields[1] || '').replace(/^\*?[\/]/, '') !== expectedAsset) throw new Error('Checksum filename mismatch');
  if (expected !== actual) throw new Error('SHA-256 mismatch: expected ' + expected + ', got ' + actual);
}

// ponytail: GitHub assets are identical on every mirror; sha256 still verifies them.
// Ceiling: a mirror serving stale bytes fails the checksum instead of being trusted.
const RELEASE_BASES = [
  'https://gh-proxy.com/https://github.com/',
  'https://ghproxy.net/https://github.com/',
  'https://github.com/',
];

function releaseBases(opts) {
  if (process.env.NINEROUTER_RELEASE_BASE) return [opts.releaseBase];
  if (opts.direct) return [opts.releaseBase];
  // Mirrors first: direct github.com times out where it is blocked, and the
  // mirrors serve byte-identical assets (the sha256 check still gates them).
  return RELEASE_BASES.map((prefix) => prefix + opts.repo + '/releases/download');
}

// Turbopack's standalone output keeps serverExternalPackages aliases as symlinks
// under .next/node_modules. Windows System32 bsdtar extracts them as reparse
// points whose target cannot be read (EPERM), so every external import fails
// ("Cannot find module 'undici-<hash>'"). Replace each link with a real copy.
function materializeAliasLinks(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = resolve(dir, readlinkSync(entryPath));
      if (!existsSync(target)) continue;
      unlinkSync(entryPath);
      cpSync(target, entryPath, { recursive: true });
    } else if (entry.isDirectory() && entry.name.startsWith('@')) {
      materializeAliasLinks(entryPath);
    }
  }
}

function currentRelease(releasesDir) {
  const marker = join(releasesDir, '.current');
  if (!existsSync(marker)) return null;
  const tag = readFileSync(marker, 'utf8').trim();
  if (!tag) return null;
  const releaseDir = join(releasesDir, tag.replace(/[\\/]/g, '_'));
  return existsSync(join(releaseDir, 'custom-server.js')) ? { tag, releaseDir } : null;
}

async function confirmUpdate(latest, current) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await Promise.race([rl.question('[9router] update available: ' + latest + ' (current: ' + current + '). Apply? [y/N] '), new Promise((done) => process.stdin.once('end', () => done('')))]);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function fetchArtifact(opts, releasesDir, tag, attempt) {
  const releaseDir = join(releasesDir, tag.replace(/[\\/]/g, '_'));
  if (existsSync(join(releaseDir, 'custom-server.js'))) {
    console.log('[9router] artifact already downloaded: ' + tag);
    return { tag, releaseDir };
  }
  const bases = releaseBases(opts);
  const base = bases[(attempt - 1) % bases.length] + '/' + encodeURIComponent(tag);
  const asset = assetName(tag);
  const tmp = mkdtempSync(join(releasesDir, '.tmp-'));
  console.log('[9router] downloading ' + asset + ' via ' + new URL(base).host + '...');
  try {
    const archive = join(tmp, asset);
    const checksum = join(tmp, asset + '.sha256');
    await download(base + '/' + encodeURIComponent(asset), archive, 'asset');
    await download(base + '/' + encodeURIComponent(asset + '.sha256'), checksum, 'asset');
    verifyChecksum(archive, checksum, asset);
    const out = join(tmp, 'out');
    mkdirSync(out);
    await run('tar', ['-xzf', asset, '-C', 'out'], { cwd: tmp });
    if (!existsSync(join(out, 'custom-server.js'))) throw new Error('Artifact has no custom-server.js');
    // Never delete the directory the live server is running from.
    if (process.env.NINEROUTER_ACTIVE_RELEASE_DIR && resolve(process.env.NINEROUTER_ACTIVE_RELEASE_DIR) === resolve(releaseDir)) {
      console.log('[9router] active release is ' + tag + '; leaving it in place');
    } else {
      rmSync(releaseDir, { recursive: true, force: true });
      renameSync(out, releaseDir);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { tag, releaseDir };
}

async function applyUpdate(opts, releasesDir, tag, attempt) {
  console.log('[9router] update attempt ' + attempt + '/3');
  const hasGit = existsSync(join(opts.projectRoot, '.git'));
  if (hasGit) {
    try {
      git(['fetch', '--tags', '--prune'], opts.projectRoot);
      git(['pull', '--ff-only'], opts.projectRoot);
    } catch (error) {
      if (!opts.updateOnly) throw error;
      console.warn('[9router] background git sync skipped: ' + error.message);
    }
  } else {
    console.log('[9router] no git repo; skipping source sync');
  }
  return fetchArtifact(opts, releasesDir, tag, attempt);
}

async function tryArtifact(opts, releasesDir, tag) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fetchArtifact(opts, releasesDir, tag, attempt);
    } catch (error) {
      last = error;
    }
  }
  throw last;
}

function pruneOldReleases(releasesDir, keepTags, activeDir) {
  // ponytail: keep current + 1 previous backup for rollback. Ceiling: no version pin/restore command.
  const norm = (t) => t.replace(/[\\\/]/g, '_');
  const keep = new Set(keepTags.filter(Boolean).map(norm));
  let entries;
  try { entries = readdirSync(releasesDir, { withFileTypes: true }); } catch { return; }
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.tmp-'))
    .map((e) => ({ name: e.name, full: join(releasesDir, e.name) }));
  // No explicit backup named: preserve the newest other dir as the single backup.
  if (keepTags.filter(Boolean).length < 2) {
    const others = dirs.filter((d) => !keep.has(d.name) && !(activeDir && resolve(activeDir) === resolve(d.full)));
    others.sort((a, b) => {
      try { return (lstatSync(b.full).mtimeMs || 0) - (lstatSync(a.full).mtimeMs || 0); } catch { return b.name.localeCompare(a.name); }
    });
    if (others[0]) keep.add(others[0].name);
  }
  for (const d of dirs) {
    if (keep.has(d.name)) continue;
    if (activeDir && resolve(activeDir) === resolve(d.full)) continue;
    try { rmSync(d.full, { recursive: true, force: true }); console.log('[9router] pruned old release: ' + d.name); } catch (err) { console.warn('[9router] prune skipped ' + d.name + ': ' + err.message); }
  }
}

function finishUpdate(release, opts, releasesDir, previousTag) {
  const envFile = join(opts.projectRoot, '.env');
  if (existsSync(envFile)) cpSync(envFile, join(release.releaseDir, '.env'), { force: true });
  writeReleaseStamp(releasesDir, release.tag);
  writeFileSync(join(releasesDir, '.current'), release.tag + '\n');
  const backup = previousTag && previousTag !== release.tag ? previousTag : null;
  pruneOldReleases(releasesDir, [release.tag, backup].filter(Boolean), process.env.NINEROUTER_ACTIVE_RELEASE_DIR);
  console.log('[9router] ready: ' + release.tag + ' -> ' + release.releaseDir);
  return release;
}

async function update(opts) {
  const releasesDir = join(opts.projectRoot, '.releases');
  mkdirSync(releasesDir, { recursive: true });
  const previous = currentRelease(releasesDir);
  let latest = null;
  let latestInfo = null;
  if (!opts.skipPull) {
    try {
      latestInfo = await latestRelease(opts);
      latest = latestInfo.tag;
    } catch (error) {
      if (!previous) throw error;
      console.warn('[9router] cannot check for updates (' + error.message + '); using ' + previous.tag);
    }
  }
  if (opts.check) {
    console.log('[9router] ' + (latest && previous?.tag !== latest
      ? 'update available: ' + latest + ' (current: ' + (previous?.tag || 'none') + ')'
      : 'up to date: ' + (previous?.tag || latest)));
    return previous ?? tryArtifact(opts, releasesDir, latest);
  }
  if (opts.skipPull || !latest || previous?.tag === latest) {
    const release = previous ?? await tryArtifact(opts, releasesDir, latest);
    if (previous && release.tag === previous.tag) {
      pruneOldReleases(releasesDir, [release.tag], process.env.NINEROUTER_ACTIVE_RELEASE_DIR);
      if (latestInfo && latestInfo.tag === release.tag) await scheduleLauncherUpdate(latestInfo, opts);
      return release;
    }
    return finishUpdate(release, opts, releasesDir, previous?.tag);
  }
  if (!opts.yes && !await confirmUpdate(latest, previous?.tag || 'none')) {
    if (!previous) throw new Error('update declined and no previous release is available');
    console.log('[9router] update skipped; using ' + previous.tag);
    return finishUpdate(previous, opts, releasesDir, null);
  }
  let release = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      release = await applyUpdate(opts, releasesDir, latest, attempt);
      break;
    } catch (error) {
      console.warn('[9router] update attempt ' + attempt + '/3 failed: ' + error.message);
    }
  }
  if (!release) {
    if (!previous) throw new Error('update failed after 3 attempts and no previous release is available');
    console.log('[9router] update failed after 3 attempts; using ' + previous.tag);
    release = previous;
  }
  release = finishUpdate(release, opts, releasesDir, previous?.tag);
  if (latestInfo && latestInfo.tag === release.tag) await scheduleLauncherUpdate(latestInfo, opts);
  return release;
}

function autoUpdateIntervalMs(opts) {
  // ponytail: minutes; default 10. 0 disables. Ceiling: no jitter (single local instance).
  // Env var wins; otherwise 9router.config.json, re-read on every tick => hot reload.
  return updateIntervalMinutes(opts.projectRoot) * 60 * 1000;
}

async function start(initialRelease, opts) {
  // No silent fallback to a second port: two instances share DATA_DIR
  // (%APPDATA%\9router) and the settings row is one JSON blob, so whichever
  // writes last reverts the other's config. `--port 20127` stays the explicit
  // opt-in for a test instance.
  const port = portNumber(opts.port) || portNumber(process.env.PORT) || PRODUCTION_PORT;
  const startupTitle = setExeTitle(join(opts.projectRoot, '.releases'), initialRelease.tag);
  if (startupTitle) console.log('[9router] title: ' + startupTitle);
  if (await portOccupied(port)) {
    console.log('[9router] port ' + port + ' is already serving; nothing started (existing instance untouched).');
    return;
  }

  let release = initialRelease;
  let child = null;
  let stopping = false;
  let restartWanted = false;
  let updating = false;

  const spawnServer = () => {
    materializeAliasLinks(join(release.releaseDir, '.next', 'node_modules'));
    console.log('[9router] starting http://localhost:' + port + ' from ' + release.releaseDir);
    process.env.NINEROUTER_ACTIVE_RELEASE_DIR = release.releaseDir;
    const env = {
      ...process.env,
      PORT: String(port),
      HOSTNAME: process.env.NINEROUTER_HOST || process.env.HOSTNAME || DEFAULT_HOST,
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      NEXT_PUBLIC_BASE_URL: process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:' + port,
      NINEROUTER_ACTIVE_RELEASE_DIR: release.releaseDir,
    };
    child = spawn(process.execPath, ['--use-system-ca', 'custom-server.js'], { cwd: release.releaseDir, env, stdio: 'inherit', windowsHide: true });
    return child;
  };

  const killChild = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    await Promise.race([new Promise((done) => child.once('exit', done)), new Promise((done) => setTimeout(done, 5000))]);
  };

  const onSignal = async () => { stopping = true; await killChild(); process.exit(0); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const maybeAutoUpdate = async () => {
    if (updating || stopping) return;
    updating = true;
    try {
      const next = await update({ ...opts, yes: true, check: false, skipPull: false });
      if (next && next.tag !== release.tag) {
        console.log('[9router] hot reload -> ' + next.tag);
        release = next;
        const hotTitle = setExeTitle(join(opts.projectRoot, '.releases'), release.tag);
        if (hotTitle) console.log('[9router] title: ' + hotTitle);
        restartWanted = true;
        await killChild();
      }
    } catch (error) {
      console.warn('[9router] auto-update skipped: ' + error.message);
    } finally {
      updating = false;
    }
  };

  // Hot reload: every 5s compare the interval from 9router.config.json with the armed one
  // and re-arm on change. autoUpdate=false just skips the update, the timer keeps watching
  // the file so flipping it back takes effect without a restart.
  let timer = null;
  let armedMs = -1;
  const armTimer = () => {
    // autoUpdate hot reload: the config file can enable it even if the launcher
    // snapshot disabled it (--skip-pull). skipPull/ENV still win (offline mode).
    let enable = opts.autoUpdate;
    if (!enable && !opts.skipPull) {
      try { enable = readConfig(opts.projectRoot || PROJECT_ROOT).autoUpdate; } catch {}
    }
    const wanted = enable ? autoUpdateIntervalMs(opts) : 0;
    if (wanted === armedMs) return;
    armedMs = wanted;
    if (timer) clearInterval(timer);
    timer = null;
    if (wanted > 0) {
      console.log('[9router] auto-update every ' + Math.round(wanted / 60000) + ' min (9router.config.json: updateCheckIntervalMinutes; 0 disables)');
      timer = setInterval(() => { void maybeAutoUpdate(); }, wanted);
      if (timer.unref) timer.unref();
    } else {
      console.log('[9router] auto-update disabled (9router.config.json: updateCheckIntervalMinutes=0)');
    }
  };
  armTimer();
  const configTimer = setInterval(armTimer, 5000);
  if (configTimer.unref) configTimer.unref();

  try {
    while (!stopping) {
      restartWanted = false;
      const c = spawnServer();
      // Next sets process.title = "next-server (v...)" in its own process; on Windows that is
      // the shared console title. One late re-assert loses to any later write, so keep ours
      // ticking for as long as the child runs (it also tracks a hot reloaded release).
      const titleTimer = setInterval(() => setExeTitle(join(opts.projectRoot, ".releases"), release.tag), 1000);
      if (titleTimer.unref) titleTimer.unref();
      const code = await new Promise((done, fail) => {
        c.once('error', fail);
        c.once('exit', (code, signal) => done(signal ? 1 : (code ?? 1)));
      });
      clearInterval(titleTimer);
      if (stopping) return;
      if (restartWanted) continue;
      if (code === 0) return;
      console.warn('[9router] server exited (' + code + '), restarting in 2s...');
      await new Promise((done) => setTimeout(done, 2000));
    }
  } finally {
    if (timer) clearInterval(timer);
  }
}

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}

async function healthOk(port, version) {
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/api/health');
    if (!response.ok) return false;
    const data = await response.json();
    return data.selfCheck === true && (!version || data.version === version);
  } catch {
    return false;
  }
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise((done) => child.once('exit', done)),
    new Promise((done) => setTimeout(done, 2000)),
  ]);
}

async function waitHealthy(port, version, child, output) {
  for (let i = 0; i < 80; i++) {
    if (await healthOk(port, version)) return;
    if (child.exitCode !== null || child.signalCode !== null) break;
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error('self-check server did not become healthy (' + version + '):\n' + output());
}


async function selfCheck() {
  const root = mkdtempSync(join(tmpdir(), '9router-launcher-'));
  const oldTag = 'v0.0.0';
  const tag = 'v0.0.1';
  const payload = join(root, 'payload');
  mkdirSync(payload);
  // Fake launcher + tagged launcher asset: exercises the exe swap path without Node SEA.
  const launcherAsset = '9router-launcher-' + tag + '.zip';
  const bundle = join(root, 'bundle');
  mkdirSync(join(bundle, 'scripts'), { recursive: true });
  writeFileSync(join(bundle, '9router.exe'), 'new\n');
  writeFileSync(join(bundle, 'scripts', 'update-and-start.mjs'), 'new-script\n');
  writeFileSync(join(root, '9router.exe'), 'old\n');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'update-and-start.mjs'), 'old-script\n');
  writeFileSync(join(root, '.launcher-version'), oldTag + '\n');
  await run('tar', ['-a', '-cf', launcherAsset, '-C', bundle, '.'], { cwd: root });
  writeFileSync(join(root, launcherAsset + '.sha256'), createHash('sha256').update(readFileSync(join(root, launcherAsset))).digest('hex') + '  ' + launcherAsset + '\n');
  // Exercise the alias symlink that Windows bsdtar breaks on extraction.
  let aliasLinked = false;
  try {
    mkdirSync(join(payload, 'node_modules', 'foo'), { recursive: true });
    writeFileSync(join(payload, 'node_modules', 'foo', 'index.js'), "module.exports = 'ok';\n");
    mkdirSync(join(payload, '.next', 'node_modules'), { recursive: true });
    symlinkSync('../../node_modules/foo', join(payload, '.next', 'node_modules', 'foo-alias'), 'dir');
    aliasLinked = true;
  } catch {
    console.log('[9router] self-check: cannot create symlinks here; skipping alias check');
  }
  const server = (version) => [
    "const http = require('http');",
    'http.createServer((req, res) => {',
    "  if (req.url === '/api/health') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, selfCheck: true, version: '" + version + "' })); }",
    "  else res.end('ok');",
    "}).listen(Number(process.env.PORT), process.env.NINEROUTER_HOST || process.env.HOSTNAME || '" + DEFAULT_HOST + "');",
    '',
  ].join('\n');
  for (const [version, name] of [['old', oldTag], ['new', tag]]) {
    writeFileSync(join(payload, 'custom-server.js'), server(version));
    const asset = assetName(name);
    await run('tar', ['-czf', asset, '-C', payload, '.'], { cwd: root });
    writeFileSync(join(root, asset + '.sha256'), createHash('sha256').update(readFileSync(join(root, asset))).digest('hex') + '  ' + asset + '\n');
  }

  const bare = join(root, 'origin.git');
  git(['init', '--bare', '-q', bare], root);
  git(['init', '-q'], root);
  git(['config', 'user.email', 'selfcheck@example.com'], root);
  git(['config', 'user.name', 'selfcheck'], root);
  git(['commit', '--allow-empty', '-qm', 'init'], root);
  git(['remote', 'add', 'origin', bare], root);
  git(['push', '-q', '-u', 'origin', 'HEAD'], root);

  const oldRelease = join(root, '.releases', oldTag);
  mkdirSync(oldRelease, { recursive: true });
  writeFileSync(join(payload, 'custom-server.js'), server('old'));
  cpSync(join(payload, 'custom-server.js'), join(oldRelease, 'custom-server.js'));
  writeFileSync(join(root, '.releases', '.current'), oldTag + '\n');

  let assetFails = 2;
  let alwaysFail = false;
  const mock = createServer((req, res) => {
    if (req.url === '/latest') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ tag_name: tag, assets: [{ name: launcherAsset }] }));
      return;
    }
    const name = decodeURIComponent((req.url || '').split('/').pop() || '');
    const file = join(root, name);
    if ((!name.startsWith('9router-standalone-') && !name.startsWith('9router-launcher-')) || !existsSync(file)) { res.statusCode = 404; res.end(); return; }
    if (name.endsWith('.tar.gz') && (alwaysFail || assetFails-- > 0)) { res.statusCode = 503; res.end(); return; }
    res.end(readFileSync(file));
  });
  await new Promise((done) => mock.listen(0, '127.0.0.1', done));
  const base = 'http://127.0.0.1:' + mock.address().port;

  const launch = async (input) => {
    const port = await freePort();
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--repo', 'test/repo', '--port', String(port)], {
      cwd: root,
      env: {
        ...process.env,
        NINEROUTER_PROJECT_ROOT: root,
        NINEROUTER_RELEASE_API: base + '/latest',
        NINEROUTER_RELEASE_BASE: base + '/download',
        NINEROUTER_UPDATE_NO_TOKEN: '1',
        NINEROUTER_AUTO_UPDATE: '0',
        NINEROUTER_LAUNCHER_PID: '999999',
        NINEROUTER_LAUNCHER_NO_RELAUNCH: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let text = '';
    child.stdout.on('data', (chunk) => { text += chunk; });
    child.stderr.on('data', (chunk) => { text += chunk; });
    child.stdin.end(input);
    return { child, port, output: () => text };
  };
  const marker = () => readFileSync(join(root, '.releases', '.current'), 'utf8').trim();

  try {
    const declined = await launch('n\n');
    await waitHealthy(declined.port, 'old', declined.child, declined.output);
    if (marker() !== oldTag) throw new Error('declined update changed the version marker');
    await stopChild(declined.child);
    const eof = await launch('');
    await waitHealthy(eof.port, 'old', eof.child, eof.output);
    await stopChild(eof.child);
    console.log('[9router] self-check: closed stdin keeps old release');
    console.log('[9router] self-check: decline keeps old release');

    const accepted = await launch('y\n');
    await waitHealthy(accepted.port, 'new', accepted.child, accepted.output);
    if (marker() !== tag) throw new Error('accepted update did not switch the version marker');
    const stamp = readFileSync(join(root, '.releases', '.updated-at'), 'utf8').trim();
    if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(stamp)) throw new Error('update stamp is not second-precision: ' + stamp);
    if (!accepted.output().includes('9Router ' + tag)) throw new Error('console title was not set: ' + accepted.output());
    if (aliasLinked && lstatSync(join(root, '.releases', tag, '.next', 'node_modules', 'foo-alias')).isSymbolicLink()) {
      throw new Error('release alias symlink was not materialized');
    }
    if (!accepted.output().includes('launcher update staged: ' + tag)) throw new Error('launcher update was not staged: ' + accepted.output());
    for (let i = 0; i < 40 && readFileSync(join(root, '.launcher-version'), 'utf8').trim() !== tag; i++) await new Promise((done) => setTimeout(done, 100));
    await new Promise((done) => setTimeout(done, 500)); // helper still owns cwd while it logs
    if (readFileSync(join(root, '9router.exe'), 'utf8') !== 'new\n') throw new Error('launcher was not swapped');
    if (readFileSync(join(root, 'scripts', 'update-and-start.mjs'), 'utf8') !== 'new-script\n') throw new Error('companion script was not swapped');
    if (readFileSync(join(root, '.launcher-version'), 'utf8').trim() !== tag) throw new Error('launcher version marker missing');
    if (!accepted.output().includes('update attempt 3/3')) throw new Error('retry limit was not reached');
    await stopChild(accepted.child);
    console.log('[9router] self-check: 3 attempts then new release');

    rmSync(join(root, '.releases', tag), { recursive: true, force: true });
    rmSync(join(root, '.releases', '.current'), { force: true });
    alwaysFail = true;
    const failed = await launch('y\n');
    const code = await new Promise((done) => failed.child.once('exit', done));
    if (code === 0 || existsSync(join(root, '.releases', '.current'))) throw new Error('failed update without an old release should error');
    if (!failed.output().includes('no previous release')) throw new Error(failed.output());
    console.log('[9router] self-check: failure without old release errors');
    writeFileSync(join(root, '.releases', '.current'), oldTag + '\n');
    const fallback = await launch('y\n');
    await waitHealthy(fallback.port, 'old', fallback.child, fallback.output);
    if (marker() !== oldTag || !fallback.output().includes('update failed after 3 attempts')) throw new Error(fallback.output());
    await stopChild(fallback.child);
    console.log('[9router] self-check: failed update keeps old release');
    console.log('[9router] self-check ok');
  } finally {
    await new Promise((done) => mock.close(done));
    try { rmSync(root, { recursive: true, force: true }); } catch (error) { console.warn('[9router] self-check cleanup: ' + error.message); }
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.selfCheck) {
  await selfCheck();
} else {
  const repo = args.repo || repoFromRemote();
  const opts = {
    projectRoot: PROJECT_ROOT,
    repo,
    tag: args.tag,
    port: args.port,
    skipPull: args.skipPull,
    check: args.check,
    yes: args.yes,
    direct: args.direct,
    updateOnly: args.updateOnly,
    apiUrl: process.env.NINEROUTER_RELEASE_API || 'https://api.github.com/repos/' + repo + '/releases/latest',
    releaseBase: process.env.NINEROUTER_RELEASE_BASE || 'https://github.com/' + repo + '/releases/download',
  };
  if (args.updateOnly) {
    const release = await update(opts);
    console.log('[9router] background update ready: ' + release.tag);
  } else if (args.backgroundUpdate) {
    const releasesDir = join(PROJECT_ROOT, '.releases');
    const current = currentRelease(releasesDir);
    if (current) {
      // Start immediately; periodic in-process update checks hot-reload to a new release.
      await start(current, { ...opts, autoUpdate: true });
    } else {
      console.log('[9router] no local release yet; downloading before first start...');
      const release = await update({ ...opts, yes: true });
      await start(release, { ...opts, autoUpdate: true });
    }
  } else {
    const result = await update(opts);
    // ponytail: --skip-pull/--no-update means no network; keep offline.
    const autoUpdate = !args.skipPull && process.env.NINEROUTER_AUTO_UPDATE !== '0';
    if (!args.check) await start(result, { ...opts, autoUpdate });
    else console.log('[9router] check ok: ' + result.tag);
  }
}
