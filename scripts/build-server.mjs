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
//   NINEROUTER_BUILD_JOBS      parallelism/worker cap (default: cores-1, also
//                              capped by free RAM at ~4GB/job to avoid thrash)
//   NINEROUTER_BUILD_MEM=0     lift everything (raw `next build` behaviour)
//
// `node <next-cli>` (scripts/spawn.mjs) instead of `npx next` for the same
// reason every other child here is shell-free — see that file's header.
//
// Deliberately NOT used: experimental.webpackMemoryOptimizations /
// webpackBuildWorker — this project builds with Turbopack, they don't apply.

import { cpus, freemem, totalmem } from "node:os";
import { runNext } from "./spawn.mjs";
import { resolveDistDir, withoutSandbox } from "./dist-dir.mjs";
import { copyStandaloneAssets } from "./copy-standalone-assets.mjs";

const HEAP_CAP_MB = 8192; // more only delays the OOM, it doesn't prevent it
const HEAP_FLOOR_MB = 1024; // below this the build is unlikely to finish
// Memory is the failure mode (an OOM kill loses the build); CPU is only a
// preference. By default the build keeps ONE physical core free (jobs =
// coreCount - 1) and also caps jobs to available free RAM (~4GB/job) so a
// busy box doesn't thrash; set NINEROUTER_BUILD_JOBS to override, or
// NINEROUTER_BUILD_MEM=0 to lift every cap.

/** Caps for the build child env, or null when disabled. Pure — unit-tested. */
export function buildLimits(env = process.env, memoryBytes = totalmem(), coreCount = cpus().length, freeMemBytes = freemem()) {
  if (env.NINEROUTER_BUILD_MEM === "0") return null;
  const heapFromEnv = Number.parseInt(env.NINEROUTER_BUILD_HEAP_MB, 10);
  const jobsFromEnv = Number.parseInt(env.NINEROUTER_BUILD_JOBS, 10);
  // ~40% of total RAM, but never more than 50% of currently free RAM (leave
  // the other half free for Turbopack's Rust side + OS + resident server).
  const totalBudgetMb = Math.floor(memoryBytes / 1024 / 1024 * 0.4);
  const freeBudgetMb = Math.floor(freeMemBytes / 1024 / 1024 * 0.5);
  const heapMb = Number.isFinite(heapFromEnv) && heapFromEnv > 0
    ? heapFromEnv
    : Math.max(HEAP_FLOOR_MB, Math.min(HEAP_CAP_MB, totalBudgetMb, freeBudgetMb));
  // Keep one physical core free for the rest of the machine unless the caller
  // pins jobs explicitly. coreCount here is logical (cpus().length); on HT
  // boxes that is already >= physical, so subtracting one still leaves a core.
  // Also cap by free RAM (~4GB/job): Turbopack + Node workers thrash when they
  // outrun available memory, which is slower than fewer jobs. Explicit override wins.
  let jobs;
  if (Number.isFinite(jobsFromEnv) && jobsFromEnv > 0) {
    jobs = jobsFromEnv;
  } else {
    const memJobs = Math.max(1, Math.floor(freeMemBytes / (4 * 1024 ** 3)));
    jobs = Math.max(1, Math.min(coreCount - 1, memJobs));
  }
  return { heapMb, jobs };
}

// Importable without launching a build.
const isMain = process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/build-server.mjs");

if (isMain) {
  const argv = process.argv.slice(2);
  const limits = buildLimits();
  // `--sandbox` sets NEXT_DIST_DIR; anything else after `--` goes to the CLI.
  const { env } = resolveDistDir(argv, { ...process.env, NEXT_TELEMETRY_DISABLED: "1" });
  const passthrough = withoutSandbox(argv); // e.g. `npm run build -- --webpack --sandbox`

  if (limits) {
    env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ""} --max-old-space-size=${limits.heapMb}`.trim();
    env.RAYON_NUM_THREADS = String(limits.jobs);
    env.UV_THREADPOOL_SIZE = String(limits.jobs);
    env.NEXT_WEBPACK_PARALLELISM = process.env.NEXT_WEBPACK_PARALLELISM || String(limits.jobs);
    // Turbopack recurses deep through the module graph; a capped thread stack
    // turns that into a worker abort that looks like a mystery build failure.
    env.RUST_MIN_STACK = process.env.RUST_MIN_STACK || "16777216";
    console.log(`[build] capped: heap ${limits.heapMb}MB, ${limits.jobs} jobs (NINEROUTER_BUILD_MEM=0 lifts this)`);
  }

  console.log(`[build] next build → ${env.NEXT_DIST_DIR}${passthrough.length ? " " + passthrough.join(" ") : ""}`);
  // `node <next-cli> build`, not `npx next build`: no shell is involved, so a
  // node.exe installed under "C:\Program Files\..." is never handed to cmd.exe
  // unquoted (DEP0190 / "'C:\Program' is not recognized").
  const code = await runNext(["build", ...passthrough], env);
  if (code !== 0) process.exit(code);

  // The asset copy lives here rather than in a `postbuild` hook: npm runs
  // lifecycle scripts in its own env, which cannot carry `--sandbox`, so
  // postbuild would copy into .next and leave the sandbox serving a page
  // with no JS. The copy is idempotent (force), so re-running is cheap.
  copyStandaloneAssets({ distDir: env.NEXT_DIST_DIR });
}
