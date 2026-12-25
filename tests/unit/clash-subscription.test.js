import { describe, it, expect } from "vitest";
import { buildClashConfig, createClashNodeAdvance, extractClashProxiesYaml, CLASH_GROUP_NAME } from "../../src/lib/network/clashCore.js";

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

  it("declares one provider per subscription with 30-min refresh and health checks", () => {
    const providers = config.match(/proxy-providers:/g) || [];
    expect(providers).toHaveLength(1);
    expect(config.match(/interval: 30/g)).toHaveLength(4);
    expect(config).toContain("url: https://sub.example/a?token=1");
    expect(config).toContain("path: ./providers/pool-a.yaml");
    expect(config).toContain("  pool-a:");
    expect(config).toContain("  pool-b:");
  });

  it("emits file providers when Node persists subscriptions locally", () => {
    const fileConfig = buildClashConfig({
      subscriptions: { "pool-a": { url: "https://sub.example/a", file: true } },
      secret: "s3cret",
      mixedPort: 7899,
    });
    expect(fileConfig).toContain("type: file");
    expect(fileConfig).toContain("path: ./providers/pool-a.yaml");
    expect(fileConfig).not.toContain("url: https://sub.example/a");
    expect(fileConfig).toContain("interval: 30");
  });

  it("extracts only the proxy list from a Clash subscription", () => {
    const yaml = [
      "mixed-port: 7890",
      "proxies:",
      "- name: node-a",
      "  type: socks5",
      "  server: 1.2.3.4",
      "  port: 1080",
      "proxy-groups:",
      "  - name: PROXY",
      "    type: select",
      "rules:",
      "  - MATCH,PROXY",
    ].join("\n");
    const out = extractClashProxiesYaml(yaml);
    expect(out).toContain("- name: node-a");
    expect(out).toContain("  port: 1080");
    expect(out.startsWith("proxies:\n")).toBe(true);
    expect(out).not.toContain("proxy-groups:");
    expect(out).not.toContain("rules:");
  });

  it("routes everything through the selector group over the providers", () => {
    expect(config).toContain(`- name: ${CLASH_GROUP_NAME}`);
    expect(config).toContain("type: select");
    expect(config).toContain("use: [pool-a, pool-b]");
    expect(config).toContain(`- MATCH,${CLASH_GROUP_NAME}`);
  });

  it("sanitizes provider names", () => {
    const out = buildClashConfig({ subscriptions: { "a b/c": "https://x" }, secret: "s", mixedPort: 1 });
    expect(out).toContain("  a_b_c:");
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
