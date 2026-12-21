// /api/settings/database gates DB export/import on a real CLI token or the
// dashboard password — holding the header alone must not skip the password.
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  json: vi.fn((body, init) => ({ status: init?.status || 200, body })),
  exportDb: vi.fn(async () => ({ settings: {}, combos: [] })),
  importDb: vi.fn(async () => {}),
  getSettings: vi.fn(async () => ({})),
  validateApiKey: vi.fn(async () => false),
  getConsistentMachineId: vi.fn(async () => "real-cli-token"),
  verifyDashboardPassword: vi.fn(async () => false),
}));

vi.mock("next/server", () => ({ NextResponse: { json: mocks.json } }));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("@/lib/localDb", () => ({
  exportDb: mocks.exportDb,
  importDb: mocks.importDb,
  getSettings: mocks.getSettings,
  validateApiKey: mocks.validateApiKey,
}));
vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardPassword: mocks.verifyDashboardPassword,
  verifyDashboardAuthToken: vi.fn(async () => false),
}));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: mocks.getConsistentMachineId }));

const route = await import("../../src/app/api/settings/database/route.js");

const req = (headers = {}, body) => ({
  headers: new Headers(headers),
  json: async () => body,
});

describe("/api/settings/database CLI token", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects a forged CLI token header on GET", async () => {
    const res = await route.GET(req({ "x-9r-cli-token": "forged" }));

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Invalid password");
    expect(mocks.exportDb).not.toHaveBeenCalled();
  });

  it("rejects a forged CLI token header on POST", async () => {
    const res = await route.POST(req({ "x-9r-cli-token": "forged" }, { password: "x" }));

    expect(res.status).toBe(401);
    expect(mocks.importDb).not.toHaveBeenCalled();
  });

  it("accepts the real CLI token on GET and POST", async () => {
    const headers = { "x-9r-cli-token": "real-cli-token" };

    expect((await route.GET(req(headers))).status).toBe(200);
    expect(mocks.exportDb).toHaveBeenCalled();

    expect((await route.POST(req(headers, { settings: {} }))).status).toBe(200);
    expect(mocks.importDb).toHaveBeenCalled();
  });
});
