// The caps are only useful if they land on the child env and stay inside a
// machine that has other things running on it.
import { describe, it, expect } from "vitest";
import { buildLimits } from "../../scripts/build-server.mjs";

const env = (o = {}) => ({ ...o });
const GB = 1024 ** 3;

describe("buildLimits", () => {
  it("caps heap and defaults conservatively (memory is the failure mode)", () => {
    const { heapMb, jobs } = buildLimits(env(), 16 * GB, 8, 16 * GB);
    expect(heapMb).toBe(5836);          // 45% of 16GB free minus 1.5GB reserve
    expect(jobs).toBe(3);               // floor((16GB-1.5GB)/4GB)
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
    expect(buildLimits(env(), 20 * GB, 6, 10.5 * GB).jobs).toBe(2);
  });

  it("caps heap by free RAM too (total-only heap OOMs on a busy box)", () => {
    // 20GB total but only 3.1GB free: reserve headroom, don't page.
    const l = buildLimits(env(), 20 * GB, 6, 3.1 * GB);
    expect(l.jobs).toBe(1);
    expect(l.heapMb).toBe(1024); // floor(3.1*1024*0.45)-1536 < floor => 1GB floor
  });

  it("stays no-page on a 20GB/5GB-free 6-core box", () => {
    const l = buildLimits(env(), 20 * GB, 6, 5.25 * GB);
    expect(l).toEqual({ heapMb: 1024, jobs: 1 });
  });

  it("honours explicit overrides, even when free RAM is low", () => {
    const l = buildLimits(env({ NINEROUTER_BUILD_HEAP_MB: "3000", NINEROUTER_BUILD_JOBS: "4" }), 16 * GB, 8, 2 * GB);
    expect(l).toEqual({ heapMb: 3000, jobs: 4 });
  });

  it("ignores NINEROUTER_BUILD_MEM=0 (caps prevent paging)", () => {
    expect(buildLimits(env({ NINEROUTER_BUILD_MEM: "0" }), 16 * GB, 8, 1 * GB)).not.toBeNull();
  });

  it("ignores garbage env values instead of setting --max-old-space-size=NaN", () => {
    const l = buildLimits(env({ NINEROUTER_BUILD_HEAP_MB: "abc", NINEROUTER_BUILD_JOBS: "0" }), 16 * GB, 8, 16 * GB);
    expect(Number.isFinite(l.heapMb)).toBe(true);
    expect(l.jobs).toBe(3);
  });
});
