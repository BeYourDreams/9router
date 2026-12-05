// The caps are only useful if they land on the child env and stay inside a
// machine that has other things running on it.
import { describe, it, expect } from "vitest";
import { buildLimits } from "../../scripts/build-server.mjs";

const env = (o = {}) => ({ ...o });
const GB = 1024 ** 3;

describe("buildLimits", () => {
  it("caps heap and defaults conservatively (memory is the failure mode)", () => {
    const { heapMb, jobs } = buildLimits(env(), 16 * GB, 8, 16 * GB);
    expect(heapMb).toBe(6553);          // ~40% of 16GB
    expect(jobs).toBe(4);               // min(cores-1=7, free/4GB=4)
  });

  it("never drops below one job even on a single-core box", () => {
    expect(buildLimits(env(), 16 * GB, 1, 16 * GB).jobs).toBe(1);
  });

  it("never exceeds 8GB of heap no matter how much RAM the box has", () => {
    expect(buildLimits(env(), 128 * GB, 32, 128 * GB).heapMb).toBe(8192);
  });

  it("keeps a floor of 1GB heap so a small box still finishes", () => {
    expect(buildLimits(env(), 2 * GB, 1, 2 * GB).heapMb).toBe(1024);
  });

  it("caps jobs by free RAM to avoid thrash on a busy box", () => {
    // 6 cores, 20GB total, but only 4.3GB free: keep it to 1 job.
    expect(buildLimits(env(), 20 * GB, 6, 4.3 * GB).jobs).toBe(1);
    expect(buildLimits(env(), 20 * GB, 6, 8.5 * GB).jobs).toBe(2);
  });

  it("caps heap by free RAM too (total-only heap OOMs on a busy box)", () => {
    // 20GB total but only 3.1GB free: 40% of total would be 8GB, which thrashes.
    const l = buildLimits(env(), 20 * GB, 6, 3.1 * GB);
    expect(l.jobs).toBe(1);
    expect(l.heapMb).toBe(1587); // floor(3.1*1024*0.5)
  });

  it("honours explicit overrides, even when free RAM is low", () => {
    const l = buildLimits(env({ NINEROUTER_BUILD_HEAP_MB: "3000", NINEROUTER_BUILD_JOBS: "4" }), 16 * GB, 8, 2 * GB);
    expect(l).toEqual({ heapMb: 3000, jobs: 4 });
  });

  it("NINEROUTER_BUILD_MEM=0 lifts every cap", () => {
    expect(buildLimits(env({ NINEROUTER_BUILD_MEM: "0" }), 16 * GB, 8, 1 * GB)).toBeNull();
  });

  it("ignores garbage env values instead of setting --max-old-space-size=NaN", () => {
    const l = buildLimits(env({ NINEROUTER_BUILD_HEAP_MB: "abc", NINEROUTER_BUILD_JOBS: "0" }), 16 * GB, 8, 16 * GB);
    expect(Number.isFinite(l.heapMb)).toBe(true);
    expect(l.jobs).toBe(4);
  });
});
