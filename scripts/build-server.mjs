// `npm run build` wrapper — caps memory and CPU.
//
// Why: a build here spawns Node (JS/SSG workers, which inherit NODE_OPTIONS)
// plus Turbopack's Rust core, and each takes a whole core and grows its heap
// until the OS says stop. On a 16-20GB box that already has a dev or production
// instance resident, that is the OOM kill or a pegged machine. `next build` has
// no flag for it, so it is set through the env Node and Rayon read.
//
// `npm run build -- --sandbox` builds into .next-sandbox instead of .next, which
// is the running production server's own working directory. See scripts/dist-dir.mjs.
//
// Every number is env-overridable — these are defaults, not a ceiling you can
// only raise by editing this file:
//   NINEROUTER_BUILD_HEAP_MB   per-process V8 heap cap (default: auto, see below)
//   NINEROUTER_BUILD_JOBS      parallelism/worker cap (default: all physical cores,
//                              also capped by free RAM to avoid paging)
//
// `node <next-cli>` (scripts/spawn.mjs) instead of `npx next` for the same
// reason every other child here is shell-free — see that file's header.
//
// Deliberately NOT used: experimental.webpackMemoryOptimizations /
// webpackBuildWorker — this project builds with Turbopack, they don't apply.

import { cpus, freemem, totalmem } from "node:os";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { run, runNext } from "./spawn.mjs";
import { resolveDistDir, wantsSandbox, withoutSandbox } from "./dist-dir.mjs";
import { portOccupied } from "./build-state.mjs";
import { DEFAULT_PORT, resolvePort } from "./server-port.mjs";
import { copyStandaloneAssets } from "./copy-standalone-assets.mjs";

const HEAP_CAP_MB = 8192;
const HEAP_FLOOR_MB = 2048; // ponytail: min 2GB heap; swap allowed on tight hosts. Upgrade: NINEROUTER_BUILD_HEAP_MB.
// Defaults prefer no paging; swap-backed builds are allowed when RAM is tight.
// Set NINEROUTER_BUILD_HEAP_MB / NINEROUTER_BUILD_JOBS to override.

function getPhysicalCoreCount(logicalCount) {
  try {
    if (process.platform === "win32") {
      const out = execSync(
        'powershell -NoProfile -Command "(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum"',
        { stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }
      ).toString().trim();
      const n = Number.parseInt(out, 10);
      if (Number.isFinite(n) && n > 0) return Math.min(n, logicalCount);
    } else {
      try {
        const out = execSync("getconf _NPROCESSORS_ONLN 2>/dev/null || nproc", { stdio: ["ignore","pipe","ignore"], timeout: 3000 }).toString().trim();
        const n = Number.parseInt(out, 10);
        if (Number.isFinite(n) && n > 0) return Math.min(n, logicalCount);
      } catch {}
    }
  } catch {}
  return logicalCount;
}

/** Caps for the build child env. Pure — unit-tested. */
export function buildLimits(env = process.env, memoryBytes = totalmem(), coreCount = cpus().length, freeMemBytes = freemem()) {
  const heapFromEnv = Number.parseInt(env.NINEROUTER_BUILD_HEAP_MB, 10);
  const jobsFromEnv = Number.parseInt(env.NINEROUTER_BUILD_JOBS, 10);
  const totalBudgetMb = Math.floor(memoryBytes / 1024 / 1024 * 0.4);
  const freeMb = Math.floor(freeMemBytes / 1024 / 1024);
  // Keep headroom for Turbopack/OS/resident apps; paging costs more than a smaller heap.
  const freeBudgetMb = Math.max(0, Math.floor(freeMb * 0.45) - 1536);
  const heapMb = Number.isFinite(heapFromEnv) && heapFromEnv > 0
    ? heapFromEnv
    : Math.max(HEAP_FLOOR_MB, Math.min(HEAP_CAP_MB, totalBudgetMb, freeBudgetMb));
  let jobs;
  if (Number.isFinite(jobsFromEnv) && jobsFromEnv > 0) {
    jobs = jobsFromEnv;
  } else {
    const physicalCores = getPhysicalCoreCount(coreCount);
    // ~4GB/job plus 1.5GB reserve; prefer no paging over parallelism.
    const memJobs = Math.max(1, Math.floor((freeMemBytes - 1.5 * 1024 ** 3) / (4 * 1024 ** 3)));
    jobs = Math.max(1, Math.min(physicalCores, memJobs));
  }
  return { heapMb, jobs };
}

const isMain = process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/build-server.mjs");

if (isMain) {
  const argv = process.argv.slice(2);
  const totalMb = Math.floor(totalmem() / 1024 / 1024);
  const minTotalMb = 2048;
  if (!process.env.NINEROUTER_BUILD_HEAP_MB && totalMb < minTotalMb) {
    // ponytail: allow swap-backed builds on low-RAM hosts. Upgrade: set NINEROUTER_BUILD_HEAP_MB.
    console.warn(`[build] Low RAM: ${totalMb}MB detected (< ${minTotalMb}MB). Proceeding; swap/disk may be used. Set NINEROUTER_BUILD_HEAP_MB to override.`);
  }
  const sandbox = wantsSandbox(argv);
  const { env } = resolveDistDir(argv, { ...process.env, NEXT_TELEMETRY_DISABLED: "1" });
  const passthrough = withoutSandbox(argv);

  // next build rmdirs <distDir>/standalone (live prod cwd). Building into .next while prod port is up = EBUSY/crash.
  // ponytail: refuse when prod port occupied; sandbox unaffected. Upgrade: --force flag.
  if (!sandbox && env.NEXT_DIST_DIR === ".next") {
    const port = resolvePort();
    const occupied = (await portOccupied(port)) ? port : ((await portOccupied(DEFAULT_PORT)) ? DEFAULT_PORT : 0);
    if (occupied) {
      console.error(
        `\n[build] Refusing to build into .next while port ${occupied} is in use (production owns .next/standalone).\n` +
        `        This would fail with EBUSY or break the running server.\n` +
        `        Verify with: npm run build -- --sandbox\n` +
        `        Real release: rebuild only when 20128 is stopped via the authorized maintenance flow.\n`
      );
      process.exit(1);
    }
  }

  const limits = buildLimits();

  if (limits) {
    env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ""} --max-old-space-size=${limits.heapMb}`.trim();
    env.RAYON_NUM_THREADS = String(limits.jobs);
    env.UV_THREADPOOL_SIZE = String(limits.jobs);
    env.NEXT_WEBPACK_PARALLELISM = process.env.NEXT_WEBPACK_PARALLELISM || String(limits.jobs);
    env.RUST_MIN_STACK = process.env.RUST_MIN_STACK || "16777216";
console.log(`[build] capped: heap ${limits.heapMb}MB, ${limits.jobs} jobs (swap allowed; set NINEROUTER_BUILD_HEAP_MB/JOBS to override)`);
  }

  // The subset icon font is a committed build input that nobody regenerates; stale
  // subsets made newly-added icon ligatures render blank (combo move-to-top/bottom).
  // Rebuild it from source every time; if tooling is missing (--omit=dev), keep the
  // committed font and continue. ponytail: Upgrade: drop committed font, always regenerate.
  const iconCode = await run(process.execPath, [fileURLToPath(new URL("./build-icon-font.mjs", import.meta.url))], env);
  if (iconCode !== 0) console.warn(`[build] icon subset skipped (exit ${iconCode}); using committed src/app/fonts font`);

  console.log(`[build] next build → ${env.NEXT_DIST_DIR}${passthrough.length ? " " + passthrough.join(" ") : ""}`);
  const code = await runNext(["build", ...passthrough], env);
  if (code !== 0) process.exit(code);

  copyStandaloneAssets({ distDir: env.NEXT_DIST_DIR });
}
