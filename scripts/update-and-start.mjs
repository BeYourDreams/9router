#!/usr/bin/env node
// Pull source, download the CI-built standalone artifact, verify sha256, then start it.
// ponytail: no archive library; Windows 10+ and Linux CI already ship tar. Never stops port 20128.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SANDBOX_DIST_DIR } from './dist-dir.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(process.env.NINEROUTER_PROJECT_ROOT || resolve(SCRIPT_DIR, '..'));
const PRODUCTION_PORT = 20128;
const FALLBACK_PORT = 20127;

const assetName = (tag) => '9router-standalone-' + tag + '.tar.gz';

function parseArgs(argv) {
  const out = { tag: '', port: '', repo: '', check: false, selfCheck: false, skipPull: false, local: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') out.check = true;
    else if (arg === '--local') out.local = true;
    else if (arg === '--self-check') out.selfCheck = true;
    else if (arg === '--skip-pull') out.skipPull = true;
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
    const result = spawnSync('git', ['remote', 'get-url', remote], { cwd: PROJECT_ROOT, encoding: 'utf8' });
    if (result.status !== 0) continue;
    const match = result.stdout.trim().match(/(?:github\.com[:/])([^/]+)\/([^/.]+?)(?:\.git)?\/?$/);
    if (match) return match[1] + '/' + match[2];
  }
  return 'decolua/9router';
}

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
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

async function latestTag(opts) {
  if (opts.tag) return opts.tag;
  const response = await fetch(opts.apiUrl, { headers: authHeaders('api') });
  if (!response.ok) throw new Error('GitHub releases API returned ' + response.status);
  const data = await response.json();
  if (!data.tag_name) throw new Error('Latest GitHub release has no tag_name');
  return data.tag_name;
}

async function download(url, destination, kind) {
  const response = await fetch(url, { headers: authHeaders(kind) });
  if (!response.ok) throw new Error('Download failed (' + response.status + '): ' + url);
  writeFileSync(destination, Buffer.from(await response.arrayBuffer()));
}

function verifyChecksum(archive, checksumFile, expectedAsset) {
  const fields = readFileSync(checksumFile, 'utf8').trim().split(/\s+/);
  const expected = (fields[0] || '').toLowerCase();
  const actual = createHash('sha256').update(readFileSync(archive)).digest('hex');
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('Bad checksum file');
  if ((fields[1] || '').replace(/^\*?[\/]/, '') !== expectedAsset) throw new Error('Checksum filename mismatch');
  if (expected !== actual) throw new Error('SHA-256 mismatch: expected ' + expected + ', got ' + actual);
}

async function fetchArtifact(opts, releasesDir) {
  const tag = await latestTag(opts);
  const releaseDir = join(releasesDir, tag.replace(/[\\/]/g, '_'));
  if (existsSync(join(releaseDir, 'custom-server.js'))) {
    console.log('[9router] artifact already downloaded: ' + tag);
    return { tag, releaseDir };
  }

  const asset = assetName(tag);
  const tmp = mkdtempSync(join(releasesDir, '.tmp-'));
  console.log('[9router] downloading ' + asset + '...');
  try {
    const archive = join(tmp, asset);
    const checksum = join(tmp, asset + '.sha256');
    const base = opts.releaseBase + '/' + encodeURIComponent(tag);
    await download(base + '/' + encodeURIComponent(asset), archive, 'asset');
    await download(base + '/' + encodeURIComponent(asset + '.sha256'), checksum, 'asset');
    verifyChecksum(archive, checksum, asset);

    const out = join(tmp, 'out');
    mkdirSync(out);
    await run('tar', ['-xzf', asset, '-C', 'out'], { cwd: tmp });
    if (!existsSync(join(out, 'custom-server.js'))) throw new Error('Artifact has no custom-server.js');
    rmSync(releaseDir, { recursive: true, force: true });
    renameSync(out, releaseDir);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { tag, releaseDir };
}

// Fallback for when no CI artifact exists for this checkout: build from source,
// reusing the sandbox dist dir so Turbopack's cache survives between runs.
// ponytail: the release dir resolves node_modules by walking up to the repo, like
// .next/standalone does; the tar artifact vendors them (see the release workflow).
// Ceiling: moving .releases outside the project root breaks it - vendor them here.
async function buildLocal(opts, releasesDir) {
  // A dirty tree is untracked by any tag, so it always rebuilds into one scratch dir.
  const dirty = git(['status', '--porcelain'], opts.projectRoot) ? '-dirty' : '';
  const tag = 'local-' + git(['rev-parse', '--short', 'HEAD'], opts.projectRoot) + dirty;
  const releaseDir = join(releasesDir, tag);
  // Same "page loads but all JS 404s" guard start-server.mjs uses.
  const complete = (dir) => existsSync(join(dir, 'custom-server.js')) && existsSync(join(dir, SANDBOX_DIST_DIR, 'static'));
  if (!dirty && complete(releaseDir)) {
    console.log('[9router] local build already present: ' + tag);
    return { tag, releaseDir };
  }

  console.log('[9router] building ' + tag + ' from source into ' + SANDBOX_DIST_DIR + '...');
  await run(process.execPath, [join(opts.projectRoot, 'scripts', 'build-server.mjs')], {
    cwd: opts.projectRoot,
    env: { ...process.env, NEXT_DIST_DIR: SANDBOX_DIST_DIR, NEXT_TELEMETRY_DISABLED: '1' },
  });

  const standalone = join(opts.projectRoot, SANDBOX_DIST_DIR, 'standalone');
  if (!existsSync(join(standalone, 'custom-server.js'))) {
    throw new Error('local build produced no ' + SANDBOX_DIST_DIR + '/standalone/custom-server.js');
  }
  rmSync(releaseDir, { recursive: true, force: true });
  mkdirSync(releaseDir, { recursive: true });
  cpSync(standalone, releaseDir, { recursive: true, force: true });
  return { tag, releaseDir };
}

async function update(opts) {
  if (!opts.skipPull) {
    console.log('[9router] fetching latest source...');
    git(['fetch', '--tags', '--prune'], opts.projectRoot);
    git(['pull', '--ff-only'], opts.projectRoot);
  }

  const releasesDir = join(opts.projectRoot, '.releases');
  mkdirSync(releasesDir, { recursive: true });

  let release = null;
  if (!opts.local) {
    try {
      release = await fetchArtifact(opts, releasesDir);
    } catch (error) {
      console.log('[9router] no release artifact (' + error.message + '); building from source.');
    }
  }
  if (!release) release = await buildLocal(opts, releasesDir);

  const { tag, releaseDir } = release;
  const envFile = join(opts.projectRoot, '.env');
  if (existsSync(envFile)) cpSync(envFile, join(releaseDir, '.env'), { force: true });
  writeFileSync(join(releasesDir, '.current'), tag + '\n');
  console.log('[9router] ready: ' + tag + ' -> ' + releaseDir);
  return release;
}

async function start(releaseDir, opts) {
  const explicitPort = portNumber(opts.port) || portNumber(process.env.PORT);
  let port = explicitPort;
  if (!port) port = (await portOccupied(PRODUCTION_PORT)) ? FALLBACK_PORT : PRODUCTION_PORT;
  if (await portOccupied(port)) {
    console.log('[9router] port ' + port + ' is already serving; nothing started (existing instance untouched).');
    return;
  }

  console.log('[9router] starting http://localhost:' + port + ' from ' + releaseDir);
  await run(process.execPath, ['custom-server.js'], {
    cwd: releaseDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOSTNAME: process.env.HOSTNAME || '127.0.0.1',
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      NEXT_PUBLIC_BASE_URL: process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:' + port,
    },
  });
}

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}

async function healthOk(port) {
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/api/health');
    if (!response.ok) return false;
    const data = await response.json();
    return data.selfCheck === true;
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

async function selfCheck() {
  const root = mkdtempSync(join(tmpdir(), '9router-launcher-'));
  const payload = join(root, 'payload');
  const tag = 'v0.0.0-selfcheck';
  const asset = assetName(tag);
  mkdirSync(payload);
  writeFileSync(join(payload, 'custom-server.js'), [
    "const http = require('http');",
    'http.createServer((req, res) => {',
    "  if (req.url === '/api/health') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, selfCheck: true })); }",
    "  else res.end('ok');",
    "}).listen(Number(process.env.PORT), process.env.HOSTNAME || '127.0.0.1');",
    '',
  ].join('\n'));
  await run('tar', ['-czf', asset, '-C', 'payload', '.'], { cwd: root });
  const hash = createHash('sha256').update(readFileSync(join(root, asset))).digest('hex');
  writeFileSync(join(root, asset + '.sha256'), hash + '  ' + asset + '\n');

  const mock = createServer((req, res) => {
    if (req.url === '/latest') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ tag_name: tag }));
      return;
    }
    const name = decodeURIComponent((req.url || '').split('/').pop() || '');
    const file = join(root, name);
    if (!name.startsWith('9router-standalone-') || !existsSync(file)) { res.statusCode = 404; res.end(); return; }
    res.end(readFileSync(file));
  });
  await new Promise((done) => mock.listen(0, '127.0.0.1', done));
  const base = 'http://127.0.0.1:' + mock.address().port;
  const port = await freePort();

  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--skip-pull', '--repo', 'test/repo', '--port', String(port)], {
    cwd: root,
    env: {
      ...process.env,
      NINEROUTER_PROJECT_ROOT: root,
      NINEROUTER_RELEASE_API: base + '/latest',
      NINEROUTER_RELEASE_BASE: base + '/download',
      NINEROUTER_UPDATE_NO_TOKEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  try {
    let ok = false;
    for (let i = 0; i < 60; i++) {
      if (await healthOk(port)) { ok = true; break; }
      if (child.exitCode !== null || child.signalCode !== null) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    if (!ok) throw new Error('self-check server did not become healthy:\n' + output);
    const current = readFileSync(join(root, '.releases', '.current'), 'utf8').trim();
    if (current !== tag) throw new Error('self-check version marker is ' + current);
    console.log('[9router] self-check ok');
  } finally {
    await stopChild(child);
    await new Promise((done) => mock.close(done));
    rmSync(root, { recursive: true, force: true });
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.selfCheck) {
  await selfCheck();
} else {
  const repo = args.repo || repoFromRemote();
  const opts = {
    projectRoot: PROJECT_ROOT,
    tag: args.tag,
    port: args.port,
    skipPull: args.skipPull,
    local: args.local,
    apiUrl: process.env.NINEROUTER_RELEASE_API || 'https://api.github.com/repos/' + repo + '/releases/latest',
    releaseBase: process.env.NINEROUTER_RELEASE_BASE || 'https://github.com/' + repo + '/releases/download',
  };
  const result = await update(opts);
  if (!args.check) await start(result.releaseDir, opts);
  else console.log('[9router] check ok: ' + result.tag);
}
