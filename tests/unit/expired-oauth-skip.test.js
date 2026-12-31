// An unrecoverable Nous refresh (invalid_grant) marks the connection expired
// while keeping isActive=true for UI visibility. Credential selection must skip
// it so requests don't repeatedly hit the dead refresh token.
import { describe, it, expect, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connections: [],
  getSettings: vi.fn(async () => ({})),
  getProxyPools: vi.fn(async () => []),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => mocks.connections),
  getProviderConnectionById: vi.fn(async () => null),
  validateApiKey: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: mocks.getSettings,
  getProxyPools: mocks.getProxyPools,
}));

const { getProviderCredentials } = await import("../../src/sse/services/auth.js");

describe("expired OAuth credential selection", () => {
  it("skips expired Nous connections while keeping active ones selectable", async () => {
    mocks.connections = [
      {
        id: "dead",
        provider: "nous",
        authType: "oauth",
        isActive: true,
        testStatus: "expired",
        accessToken: "bad",
        refreshToken: "spent",
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
      {
        id: "good",
        provider: "nous",
        authType: "apikey",
        isActive: true,
        testStatus: "active",
        apiKey: "portal-key",
      },
    ];
    const picked = await getProviderCredentials("nous");
    expect(picked?.connectionId).toBe("good");
  });

  it("returns null when the only Nous connection is expired", async () => {
    mocks.connections = [
      {
        id: "dead",
        provider: "nous",
        authType: "oauth",
        isActive: true,
        testStatus: "expired",
        accessToken: "bad",
        refreshToken: "spent",
      },
    ];
    expect(await getProviderCredentials("nous")).toBeNull();
  });
});
