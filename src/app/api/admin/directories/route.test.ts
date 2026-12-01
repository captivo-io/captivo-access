import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const role = { value: "ADMIN" };
const count = { value: 0 };
const limits = { value: {} as Record<string, number> };
const save = vi.fn();
const audit = vi.fn();
vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (h: unknown) => h }));
vi.mock("@/lib/current-user", () => ({ getCurrentUser: async () => ({ id: "a1", email: "a@x", role: role.value }) }));
vi.mock("@/lib/db", () => ({ db: { directory: { count: async () => count.value } } }));
vi.mock("@/lib/directory/config", () => ({ listDirectories: async () => [], saveDirectory: (...a: unknown[]) => save(...a) }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: (a: unknown) => audit(a) }));
vi.mock("@/lib/tenant/envelope", async () => {
  class LimitError extends Error { constructor(public key: string, public max: number) { super("limit"); } }
  return {
    LimitError,
    assertWithinLimit: async (key: string, n: number) => { const max = limits.value[key]; if (max !== undefined && n >= max) throw new LimitError(key, max); },
  };
});

import { POST } from "./route";

const post = (body: unknown) => POST(new NextRequest("http://x/api/admin/directories", { method: "POST", body: JSON.stringify(body) }));
const BODY = { name: "css.lab", baseDN: "DC=css,DC=lab", host: "dc.css.lab", security: "LDAPS", connectorIds: ["cw"] };

describe("adding a directory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    role.value = "ADMIN";
    count.value = 1;
    limits.value = {};
    save.mockResolvedValue({ ok: true, id: "d2" });
  });

  it("needs the configure capability", async () => {
    role.value = "OPERATOR";
    expect((await post(BODY)).status).toBe(403);
    expect(save).not.toHaveBeenCalled();
  });

  it("is unlimited without a maxDirectories limit, and audited", async () => {
    count.value = 40;
    const res = await post(BODY);
    expect(await res.json()).toEqual({ ok: true, id: "d2" });
    expect(save.mock.calls[0]).toEqual([null, expect.objectContaining({ domain: "css.lab", connectorIds: ["cw"] })]);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "config.directory_create", targetId: "d2" }));
  });

  it("is refused at the plan's directory allowance", async () => {
    limits.value = { maxDirectories: 1 };
    const res = await post(BODY);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "limit_reached", limit: "maxDirectories", max: 1 });
    expect(save).not.toHaveBeenCalled();
  });

  it("refuses a connector that is not the tenant's (or revoked)", async () => {
    save.mockResolvedValue({ ok: false, error: "connector_not_found" });
    const res = await post(BODY);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "connector_not_found" });
    expect(audit).not.toHaveBeenCalled();
  });

  it("refuses a body without a domain", async () => {
    expect((await post({ name: "x", baseDN: "o=x" })).status).toBe(400);
  });
});
