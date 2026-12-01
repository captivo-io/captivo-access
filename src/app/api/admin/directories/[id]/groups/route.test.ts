import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const role = { value: "ADMIN" };
const dir = { value: null as Record<string, unknown> | null };
vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (h: unknown) => h }));
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => "t1" }));
vi.mock("@/lib/current-user", () => ({ getCurrentUser: async () => ({ id: "a1", email: "a@x", role: role.value }) }));
vi.mock("@/lib/directory/config", () => ({ getDirectory: async () => dir.value, getDirectoryBindPassword: async () => "pw" }));
vi.mock("@/lib/connector/dataplane", () => ({ searchDirectoryGroups: vi.fn(), directoryResolveTimeoutMs: () => 4000 }));

import { GET } from "./route";
import { searchDirectoryGroups } from "@/lib/connector/dataplane";

const call = (q: string) => GET(new NextRequest(`http://x/api/admin/directories/d1/groups?q=${encodeURIComponent(q)}`), { params: Promise.resolve({ id: "d1" }) });
const conn = (id: string, online = true) => ({ id, name: id, status: online ? "ONLINE" : "OFFLINE", online, version: "2.91.8", vaultPublicKey: null, priority: 0 });
const DIR = { id: "d1", enabled: true, host: "dc", port: 389, security: "PLAIN", insecureSkipVerify: false, caCertPem: "", baseDN: "DC=corp,DC=local", bindDN: "CN=svc", connectors: [conn("c1")] };

describe("directory group search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    role.value = "ADMIN";
    dir.value = DIR;
  });

  it("is for admins who can configure", async () => {
    role.value = "AUDITOR";
    expect((await call("ops")).status).toBe(403);
  });

  it("asks the directory nothing for fewer than two characters", async () => {
    expect(await (await call(" o ")).json()).toEqual({ ok: true, groups: [] });
    expect(searchDirectoryGroups).not.toHaveBeenCalled();
  });

  it("says so when the directory is off or has no connector", async () => {
    dir.value = { ...DIR, enabled: false };
    expect((await (await call("ops")).json()).ok).toBe(false);
    dir.value = { ...DIR, connectors: [] };
    expect((await (await call("ops")).json()).ok).toBe(false);
    expect(searchDirectoryGroups).not.toHaveBeenCalled();
  });

  it("is a 404 for a directory of another tenant (RLS hides it)", async () => {
    dir.value = null;
    expect((await call("ops")).status).toBe(404);
  });

  it("returns the directory's groups, asked through its own connector for this tenant", async () => {
    vi.mocked(searchDirectoryGroups).mockResolvedValue({ groups: [{ name: "DB-Ops", dn: "CN=DB-Ops,DC=corp,DC=local" }], truncated: true });
    const body = await (await call("ops")).json();
    expect(body).toEqual({ ok: true, groups: [{ name: "DB-Ops", dn: "CN=DB-Ops,DC=corp,DC=local" }], truncated: true });
    expect(vi.mocked(searchDirectoryGroups).mock.calls[0][0]).toMatchObject({ connectorId: "c1", tenantId: "t1", query: "ops", bindPassword: "pw" });
  });

  it("fails over to the next connector, then passes a directory error on", async () => {
    dir.value = { ...DIR, connectors: [conn("c1"), conn("c2")] };
    vi.mocked(searchDirectoryGroups)
      .mockResolvedValueOnce({ groups: [], error: "connector offline" })
      .mockResolvedValueOnce({ groups: [], error: "The directory did not answer in time." });
    expect(await (await call("ops")).json()).toEqual({ ok: false, groups: [], error: "The directory did not answer in time." });
    expect(vi.mocked(searchDirectoryGroups).mock.calls.map(([b]) => b.connectorId)).toEqual(["c1", "c2"]);
  });
});
