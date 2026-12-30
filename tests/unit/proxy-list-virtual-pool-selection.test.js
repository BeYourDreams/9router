import { describe, expect, it } from "vitest";
import { PROXY_LIST_POOL_ID } from "../../src/lib/network/connectionProxy.js";
import { getProxyPoolById } from "@/lib/db/repos/proxyPoolsRepo.js";
import { PUT } from "../../src/app/api/providers/[id]/route.js";
import { POST } from "../../src/app/api/providers/route.js";

const state = { connection: { id: "conn-1", provider: "openai", apiKey: "k", providerSpecificData: {} } };
vi.mock("@/models", () => ({
  getProviderConnectionById: async () => state.connection,
  updateProviderConnection: async (id, patch) => {
    state.connection = { ...state.connection, ...patch, providerSpecificData: { ...state.connection.providerSpecificData, ...patch.providerSpecificData } };
    return state.connection;
  },
  createProviderConnection: async (data) => ({ id: "conn-2", ...data }),
  getProviderNodeById: async () => null,
  getProxyPoolById,
}));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: async () => state.connection }));

describe("virtual proxy list selection", () => {
  it("resolves the virtual pool by id", async () => {
    const pool = await getProxyPoolById(PROXY_LIST_POOL_ID);
    expect(pool).toMatchObject({ id: PROXY_LIST_POOL_ID, name: "Proxy List (auto refresh)", type: "proxyList", virtual: true });
  });

  it("accepts the virtual pool when updating a connection's proxy", async () => {
    const res = await PUT(new Request("http://localhost/api/providers/conn-1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proxyPoolId: PROXY_LIST_POOL_ID }),
    }), { params: Promise.resolve({ id: "conn-1" }) });
    expect(res.status).toBe(200);
    expect((await res.json()).connection.providerSpecificData.proxyPoolId).toBe(PROXY_LIST_POOL_ID);
  });

  it("accepts the virtual pool when creating a connection", async () => {
    const res = await POST(new Request("http://localhost/api/providers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "openai", apiKey: "k", name: "test", proxyPoolId: PROXY_LIST_POOL_ID }),
    }));
    expect(res.status).toBe(201);
    expect((await res.json()).connection.providerSpecificData.proxyPoolId).toBe(PROXY_LIST_POOL_ID);
  });
});
