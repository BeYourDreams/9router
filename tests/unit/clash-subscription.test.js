import { describe, it, expect } from "vitest";
import { buildClashConfig, createClashNodeAdvance, CLASH_GROUP_NAME } from "../../src/lib/network/clashCore.js";

describe("buildClashConfig", () => {
  const config = buildClashConfig({
    subscriptions: { "pool-a": "https://sub.example/a?token=1", "pool-b": "https://sub.example/b" },
    secret: "s3cret",
    mixedPort: 7899,
  });

  it("binds the tunnel to loopback and the controller to a fixed port", () => {
    expect(config).toContain("mixed-port: 7899");
    expect(config).toContain("bind-address: 127.0.0.1");
    expect(config).toContain("external-controller: 127.0.0.1:9090");
    expect(config).toContain("secret: s3cret");
  });

  it("declares one provider per subscription with hourly refresh and 30-min health checks", () => {
    const providers = config.match(/proxy-providers:/g) || [];
    expect(providers).toHaveLength(1);
    expect(config.match(/interval: 3600/g)).toHaveLength(2);
    expect(config.match(/interval: 1800/g)).toHaveLength(2);
    expect(config).toContain("url: https://sub.example/a?token=1");
    expect(config).toContain("path: ./providers/pool-a.yaml");
    expect(config).toContain("  - name: pool-a");
    expect(config).toContain("  - name: pool-b");
  });

  it("routes everything through the selector group over the providers", () => {
    expect(config).toContain(`- name: ${CLASH_GROUP_NAME}`);
    expect(config).toContain("type: select");
    expect(config).toContain("use: [pool-a, pool-b]");
    expect(config).toContain(`- MATCH,${CLASH_GROUP_NAME}`);
  });

  it("sanitizes provider names", () => {
    const out = buildClashConfig({ subscriptions: { "a b/c": "https://x" }, secret: "s", mixedPort: 1 });
    expect(out).toContain("  - name: a_b_c");
    expect(out).toContain("use: [a_b_c]");
  });

  it("omits providers and rules when there are no subscriptions", () => {
    const out = buildClashConfig({ subscriptions: {}, secret: "s", mixedPort: 1 });
    expect(out).not.toContain("proxy-providers");
    expect(out).not.toContain("rules");
  });
});

describe("createClashNodeAdvance", () => {
  const nodes = [
    { name: "slow", delay: 900, alive: true },
    { name: "dead", delay: null, alive: false },
    { name: "fast", delay: 120, alive: true },
    { name: "mid", delay: 400, alive: true },
  ];

  it("walks only alive nodes in latency order and reports exhaustion", async () => {
    const selected = [];
    const advance = createClashNodeAdvance(nodes, async (name) => { selected.push(name); });
    expect(advance.nodeOrder).toEqual(["fast", "mid", "slow"]);
    expect(await advance.advance()).toBe(true);
    expect(await advance.advance()).toBe(true);
    expect(await advance.advance()).toBe(true);
    expect(await advance.advance()).toBe(false);
    expect(selected).toEqual(["fast", "mid", "slow"]);
  });

  it("skips nodes whose selection fails and keeps going", async () => {
    const tried = [];
    const advance = createClashNodeAdvance(nodes, async (name) => {
      tried.push(name);
      if (name === "slow") throw new Error("gone");
    });
    expect(await advance.advance()).toBe(true);
    expect(await advance.advance()).toBe(true);
    // The last node is unreachable: the walk reports exhaustion, not success.
    expect(await advance.advance()).toBe(false);
    expect(await advance.advance()).toBe(false);
    expect(tried).toEqual(["fast", "mid", "slow"]);
  });

  it("handles an empty or missing node list", async () => {
    expect((await createClashNodeAdvance([]).advance())).toBe(false);
    expect((await createClashNodeAdvance(null).advance())).toBe(false);
  });
});
