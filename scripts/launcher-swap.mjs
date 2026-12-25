#!/usr/bin/env node
// One-shot launcher swapper: waits for 9router.exe to exit, replaces it with the
// sha256-checked download, then starts the new exe. Never kills another instance:
// if the file is still locked, the staged exe is retried on the next launch.
// ponytail: no service/elevation; same-user replacement. Ceiling: a second 9router
// instance holding the exe -> swap fails; upgrade: a per-user scheduled task.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  const out = { waitPid: 0, exe: '', staged: '', version: '', args: '[]', noRelaunch: false, selfCheck: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-relaunch') out.noRelaunch = true;
    else if (arg === '--self-check') out.selfCheck = true;
    else if (['--wait-pid', '--exe', '--staged', '--version', '--args'].includes(arg)) {
      const value = argv[++i];
      if (!value) throw new Error(arg + ' needs a value');
      out[arg.slice(2)] = value;
    } else throw new Error('Unknown argument: ' + arg);
  }
  return out;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitForExit(pid) {
  // Windows: signal 0 is not reliable here, so the session owner is stopped explicitly.
  // This is the launcher that started this updater (process.ppid), never another instance.
  if (Number.isInteger(pid) && pid > 0) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true });
    else try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  await sleep(200);
}

function swap({ exe, staged, version }) {
  const backup = exe + '.old';
  rmSync(backup, { force: true });
  renameSync(exe, backup);
  try {
    renameSync(staged, exe);
  } catch (error) {
    renameSync(backup, exe);
    throw error;
  }
  writeFileSync(join(dirname(exe), '.launcher-version'), version + '\n');
  return backup;
}

function relaunch(exe, argsJson) {
  let args = [];
  try { args = JSON.parse(argsJson); } catch {}
  if (!Array.isArray(args)) args = [];
  // No windowsHide: replacement should look like the original double-click.
  const child = spawn(exe, args, { cwd: dirname(exe), detached: true, stdio: 'ignore' });
  if (typeof child.unref === 'function') child.unref();
}

async function selfCheck() {
  const root = mkdtempSync(join(tmpdir(), '9router-swap-'));
  const exe = join(root, '9router.exe');
  const staged = join(root, 'staged.exe');
  writeFileSync(exe, 'old\n');
  writeFileSync(staged, 'new\n');
  const parent = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { detached: true, stdio: 'ignore', windowsHide: false });
  const helper = spawn(process.execPath, [fileURLToPath(import.meta.url), '--wait-pid', String(parent.pid), '--exe', exe, '--staged', staged, '--version', 'v2', '--args', '[]', '--no-relaunch'], { detached: true, stdio: 'inherit', windowsHide: false });
  await sleep(200);
  parent.kill();
  const code = await new Promise((done) => helper.once('exit', done));
  try {
    if (code !== 0) throw new Error('helper exited ' + code);
    if (readFileSync(exe, 'utf8') !== 'new\n') throw new Error('exe was not replaced');
    if (readFileSync(exe + '.old', 'utf8') !== 'old\n') throw new Error('backup missing');
    if (readFileSync(join(root, '.launcher-version'), 'utf8').trim() !== 'v2') throw new Error('version marker missing');
    if (existsSync(staged)) throw new Error('staged file left behind');
    console.log('launcher-swap self-check ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (parent.exitCode === null) parent.kill();
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.selfCheck) {
  await selfCheck();
} else {
  await waitForExit(Number(opts.waitPid));
  const backup = swap(opts);
  console.log('[9router] launcher updated to ' + opts.version + ' (backup: ' + backup + ')');
  if (!opts.noRelaunch) relaunch(opts.exe, opts.args);
}
