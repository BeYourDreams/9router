import { describe, it, expect } from "vitest";
import { parseProxyListText } from "../../src/lib/proxyListFetcher.js";
import { isClashSubscriptionPool } from "../../src/lib/clashScheduler.js";

describe("batch proxy list parsing", () => {
  it("parses JSON free proxy lists and skips unsupported SOCKS entries", () => {
    const out = parseProxyListText(JSON.stringify([
      { ip: "1.2.3.4", port: 8080, protocol: "http" },
      { ip: "5.6.7.8", port: 1080, protocol: "socks5" },
      { ip: "9.10.11.12", port: 1080, protocol: "socks4" },
    ]));
    expect(out.map((p) => p.proxyUrl)).toEqual(["http://1.2.3.4:8080"]);
  });

  it("parses plain-text lines and comments", () => {
    const out = parseProxyListText("# comment\n1.2.3.4:8080\nhttp://user:pass@5.6.7.8:3128\n1.2.3.4:8080\n");
    expect(out.map((p) => p.proxyUrl)).toEqual(["http://1.2.3.4:8080", "http://user:pass@5.6.7.8:3128"]);
  });

  it("treats clash and legacy subscription types as batch subscriptions", () => {
    expect(isClashSubscriptionPool({ type: "clash" })).toBe(true);
    expect(isClashSubscriptionPool({ type: "subscription" })).toBe(true);
    expect(isClashSubscriptionPool({ type: "http" })).toBe(false);
  });
});
