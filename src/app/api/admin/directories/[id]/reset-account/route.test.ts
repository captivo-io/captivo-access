import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const update = vi.fn();
vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (h: unknown) => h }));
vi.mock("@/lib/current-user", () => ({ getCurrentUser: async () => ({ id: "a1", email: "a@x", role: "ADMIN" }) }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { directory: { update: (a: unknown) => update(a) } } }));
const conn = (id: string, key: string | null) => ({ id, name: id, status: "ONLINE", online: true, version: "2.91.8", vaultPublicKey: key, priority: 0 });
vi.mock("@/lib/directory/config", () => ({
  getDirectory: async (id: string) => (id === "acme" ? { id: "acme", name: "acme.local", host: "dc.acme.local", port: 636, connectors: [conn("home", "KEY_HOME"), conn("lab", "KEY_LAB")] } : null),
}));

import { PUT } from "./route";

const SEAL = (n: number) => "cv1:" + Buffer.alloc(60, n).toString("base64");
const put = (id: string, seals: Record<string, string>) =>
  PUT(new NextRequest(`http://x/api/admin/directories/${id}/reset-account`, { method: "PUT", body: JSON.stringify({ username: "ACME\\captivo.reconcile", host: "dc.acme.local", port: 636, seals }) }), { params: Promise.resolve({ id }) });

describe("the directory's password reset account", () => {
  beforeEach(() => update.mockReset());

  it("keeps only the seals for the directory's own connectors", async () => {
    const res = await put("acme", { KEY_HOME: SEAL(1), KEY_LAB: SEAL(2), KEY_CW: SEAL(3) });
    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledWith({ where: { id: "acme" }, data: { resetUsername: "ACME\\captivo.reconcile", resetSeals: { KEY_HOME: SEAL(1), KEY_LAB: SEAL(2) } } });
  });

  it("refuses when no seal is for a bound connector", async () => {
    expect((await put("acme", { KEY_CW: SEAL(3) })).status).toBe(409);
    expect(update).not.toHaveBeenCalled();
  });

  it("is a 404 for a directory that is not the tenant's", async () => {
    expect((await put("other", { KEY_HOME: SEAL(1) })).status).toBe(404);
  });
});
