/**
 * The platform console's routes: who may call them (platform operators only,
 * everyone else gets the same 404), from where (writes must come from the
 * console's own origin), what must be confirmed, and that each change lands in
 * the platform audit log.
 */
import { vi, describe, it, expect, beforeEach } from "vitest";

vi.mock("@/lib/tenant/request", () => ({
  withTenantRoute: (h: unknown) => h,
  withDeferredTenantRoute: (h: (t: null, ...a: unknown[]) => unknown) => (...a: unknown[]) => h(null, ...a),
  inTenant: (_t: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/platform/auth", () => ({ requirePlatformAdmin: vi.fn() }));
vi.mock("@/lib/platform/audit", () => ({ recordPlatformAction: vi.fn() }));
vi.mock("@/lib/platform/tenants", async () => {
  const actual = await vi.importActual<typeof import("@/lib/platform/tenants")>("@/lib/platform/tenants");
  return { ...actual, getTenant: vi.fn(), listTenants: vi.fn(), setTenantStatus: vi.fn(), deleteTenant: vi.fn(), updateTenant: vi.fn(), createTenant: vi.fn(), announcePlanChange: vi.fn() };
});
vi.mock("@/lib/platform/tenant-admin", () => ({ forceLogoutTenant: vi.fn(async () => 3) }));
vi.mock("@/lib/platform/admins", () => ({ endPlatformAdminSessions: vi.fn(async () => 2), revokePlatformInvite: vi.fn(), reissuePlatformInvite: vi.fn(), invitePlatformAdmin: vi.fn(), removePlatformAdmin: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({ currentSessionId: vi.fn(async () => "sess-current") }));
vi.mock("@/lib/db", () => ({ db: { user: { findUnique: vi.fn(async () => ({ email: "other@example.com" })) } } }));
vi.mock("@/lib/platform/sql", () => ({ findUsers: vi.fn(async () => []), FIND_USER_MIN: 2, adminEvents: vi.fn(async () => []), accessEvents: vi.fn(async () => []) }));
vi.mock("@/lib/platform/health", () => ({ clearHealthCache: vi.fn(), tenantsHealth: vi.fn(async () => new Map()), healthProblems: vi.fn(() => []) }));
vi.mock("@/lib/email/mailer", () => ({ sendMail: vi.fn(async () => ({ sent: true })) }));
vi.mock("@/lib/tenant/scope", () => ({ withTenant: (_t: unknown, fn: () => unknown) => fn(), SLOW_SCOPE_BUDGET_MS: 30_000 }));

import { requirePlatformAdmin } from "@/lib/platform/auth";
import { recordPlatformAction } from "@/lib/platform/audit";
import { getTenant, listTenants, setTenantStatus, deleteTenant, updateTenant, createTenant, announcePlanChange } from "@/lib/platform/tenants";
import { forceLogoutTenant } from "@/lib/platform/tenant-admin";
import { endPlatformAdminSessions, revokePlatformInvite } from "@/lib/platform/admins";
import { findUsers, adminEvents } from "@/lib/platform/sql";
import { PlatformError } from "@/lib/platform/tenants";
import { POST as statusPOST } from "./tenants/[id]/status/route";
import { POST as logoutPOST } from "./tenants/[id]/logout/route";
import { POST as deletePOST } from "./tenants/[id]/delete/route";
import { POST as planPOST } from "./tenants/[id]/plan/route";
import { PATCH as tenantPATCH } from "./tenants/[id]/route";
import { POST as createPOST } from "./tenants/route";
import { POST as adminLogoutPOST } from "./admins/[id]/logout/route";
import { DELETE as inviteDELETE } from "./admins/invites/[id]/route";
import { GET as usersGET } from "./users/route";
import { GET as exportGET } from "./activity/export/route";
import { POST as probePOST } from "./probe/route";

const mock = (f: unknown) => f as ReturnType<typeof vi.fn>;
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/json" };
type Init = { method?: string; body?: unknown; headers?: Record<string, string> };
function req(path: string, init: Init = {}) {
  const r = new Request(`http://platform.example.com${path}`, {
    method: init.method ?? "POST",
    headers: init.headers ?? SAME,
    body: init.body === undefined || init.method === "GET" ? undefined : JSON.stringify(init.body),
  });
  return Object.assign(r, { nextUrl: new URL(r.url) }) as never;
}
const params = (p: Record<string, string>) => ({ params: Promise.resolve(p) }) as never;
const TENANT = { id: "t1", slug: "acme", name: "Acme", status: "ACTIVE", plan: "free", deletedAt: null, limits: {}, capabilities: {}, notes: null };
const NOT_FOUND = new Error("NEXT_NOT_FOUND");

beforeEach(() => {
  vi.clearAllMocks();
  mock(requirePlatformAdmin).mockResolvedValue({ id: "op1", email: "op@example.com", role: "PLATFORM" });
  mock(getTenant).mockResolvedValue(TENANT);
  mock(listTenants).mockResolvedValue([TENANT]);
});

describe("authorisation: only platform operators", () => {
  const calls: [string, () => Promise<unknown>][] = [
    ["suspend", () => statusPOST(req("/s", { body: { status: "SUSPENDED", confirm: true } }), params({ id: "t1" }))],
    ["end tenant sessions", () => logoutPOST(req("/l", { body: { confirm: true } }), params({ id: "t1" }))],
    ["delete", () => deletePOST(req("/d", { body: { confirmSlug: "acme" } }), params({ id: "t1" }))],
    ["plan", () => planPOST(req("/p", { body: { plan: "pro" } }), params({ id: "t1" }))],
    ["create", () => createPOST(req("/c", { body: { name: "B", slug: "b", adminEmail: "a@b.co" } }), params({}))],
    ["end operator sessions", () => adminLogoutPOST(req("/o", { body: { confirm: true } }), params({ id: "op2" }))],
    ["revoke invite", () => inviteDELETE(req("/i", { method: "DELETE", body: { confirm: true } }), params({ id: "inv1" }))],
    ["find a user", () => usersGET(req("/u?email=ab", { method: "GET" }), params({}))],
    ["CSV", () => exportGET(req("/e", { method: "GET" }), params({}))],
    ["probe", () => probePOST(req("/pr", { body: {} }), params({}))],
  ];
  it.each(calls)("%s answers 404 to a non-operator and changes nothing", async (_n, call) => {
    mock(requirePlatformAdmin).mockRejectedValue(NOT_FOUND);
    await expect(call()).rejects.toThrow("NEXT_NOT_FOUND");
    for (const f of [setTenantStatus, forceLogoutTenant, deleteTenant, updateTenant, createTenant, endPlatformAdminSessions, revokePlatformInvite, findUsers, adminEvents, recordPlatformAction]) expect(f).not.toHaveBeenCalled();
  });
});

describe("origin: writes from another page are refused", () => {
  it.each([
    ["cross-site", { "sec-fetch-site": "cross-site" }],
    ["a sibling tenant host", { "sec-fetch-site": "same-site" }],
    ["no browser marker", { "content-type": "text/plain" }],
  ])("%s → 403", async (_n, headers) => {
    const res = await statusPOST(req("/s", { body: { status: "SUSPENDED", confirm: true }, headers }), params({ id: "t1" })) as Response;
    expect(res.status).toBe(403);
    expect(setTenantStatus).not.toHaveBeenCalled();
  });
});

describe("confirmations", () => {
  it("suspend needs confirm:true; resume does not", async () => {
    let res = await statusPOST(req("/s", { body: { status: "SUSPENDED" } }), params({ id: "t1" })) as Response;
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "confirm_required" });
    expect(setTenantStatus).not.toHaveBeenCalled();
    res = await statusPOST(req("/s", { body: { status: "SUSPENDED", confirm: true } }), params({ id: "t1" })) as Response;
    expect(res.status).toBe(200);
    expect(setTenantStatus).toHaveBeenCalledWith("t1", "SUSPENDED");
    expect(forceLogoutTenant).toHaveBeenCalledWith("t1");
    expect(recordPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: "platform.tenant.suspend" }));
    res = await statusPOST(req("/s", { body: { status: "ACTIVE" } }), params({ id: "t1" })) as Response;
    expect(res.status).toBe(200);
  });

  it("delete needs the slug typed exactly", async () => {
    const res = await deletePOST(req("/d", { body: { confirmSlug: "acm" } }), params({ id: "t1" })) as Response;
    expect(res.status).toBe(400);
    expect(deleteTenant).not.toHaveBeenCalled();
    expect(forceLogoutTenant).not.toHaveBeenCalled();
    const ok = await deletePOST(req("/d", { body: { confirmSlug: "acme" } }), params({ id: "t1" })) as Response;
    expect(ok.status).toBe(200);
    expect(recordPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: "platform.tenant.delete" }));
    // What the workspace has open is closed at the data plane, not only its rows removed.
    expect(forceLogoutTenant).toHaveBeenCalledWith("t1");
    expect(deleteTenant).toHaveBeenCalledWith("t1");
  });

  it("ending a tenant's sessions needs confirm:true", async () => {
    expect((await logoutPOST(req("/l", { body: {} }), params({ id: "t1" })) as Response).status).toBe(400);
    expect(forceLogoutTenant).not.toHaveBeenCalled();
    expect((await logoutPOST(req("/l", { body: { confirm: true } }), params({ id: "t1" })) as Response).status).toBe(200);
  });

  it("ending an operator's sessions needs confirm:true, and on your own row keeps this sign-in", async () => {
    expect((await adminLogoutPOST(req("/o", { body: {} }), params({ id: "op1" })) as Response).status).toBe(400);
    expect(endPlatformAdminSessions).not.toHaveBeenCalled();
    const res = await adminLogoutPOST(req("/o", { body: { confirm: true } }), params({ id: "op1" })) as Response;
    expect(await res.json()).toMatchObject({ ok: true, keptCurrent: true });
    expect(endPlatformAdminSessions).toHaveBeenCalledWith("op1", "sess-current");
    await adminLogoutPOST(req("/o", { body: { confirm: true } }), params({ id: "op2" }));
    expect(endPlatformAdminSessions).toHaveBeenLastCalledWith("op2", null);
    expect(recordPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: "platform.admin.force_logout" }));
  });

  it("revoking an invite needs confirm:true; one accepted meanwhile answers 409", async () => {
    expect((await inviteDELETE(req("/i", { method: "DELETE", body: {} }), params({ id: "inv1" })) as Response).status).toBe(400);
    expect(revokePlatformInvite).not.toHaveBeenCalled();
    mock(revokePlatformInvite).mockResolvedValueOnce({ email: "x@example.com" });
    expect((await inviteDELETE(req("/i", { method: "DELETE", body: { confirm: true } }), params({ id: "inv1" })) as Response).status).toBe(200);
    expect(recordPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: "platform.admin.invite_revoke" }));
    mock(revokePlatformInvite).mockRejectedValueOnce(new PlatformError("already_used"));
    expect((await inviteDELETE(req("/i", { method: "DELETE", body: { confirm: true } }), params({ id: "inv1" })) as Response).status).toBe(409);
  });
});

describe("plan and create", () => {
  it("refuses an unknown plan and audits a change", async () => {
    expect((await planPOST(req("/p", { body: { plan: "gold" } }), params({ id: "t1" })) as Response).status).toBe(400);
    expect(updateTenant).not.toHaveBeenCalled();
    expect(announcePlanChange).not.toHaveBeenCalled();
    expect((await planPOST(req("/p", { body: { plan: "enterprise" } }), params({ id: "t1" })) as Response).status).toBe(200);
    expect(updateTenant).toHaveBeenCalledWith("t1", expect.objectContaining({ plan: "enterprise", name: "Acme" }));
    expect(recordPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: "platform.tenant.plan", metadata: { from: "free", to: "enterprise" } }));
  });

  it("reports a plan change to Captivo ID after the local change, and not for a no-op", async () => {
    const order: string[] = [];
    mock(updateTenant).mockImplementation(async () => { order.push("update"); });
    mock(announcePlanChange).mockImplementation(() => { order.push("announce"); });
    expect((await planPOST(req("/p", { body: { plan: "pro" } }), params({ id: "t1" })) as Response).status).toBe(200);
    expect(announcePlanChange).toHaveBeenCalledWith("t1");
    expect(order).toEqual(["update", "announce"]);
    vi.clearAllMocks();
    mock(getTenant).mockResolvedValue(TENANT);
    expect((await planPOST(req("/p", { body: { plan: "free" } }), params({ id: "t1" })) as Response).status).toBe(200);
    expect(announcePlanChange).not.toHaveBeenCalled();
  });

  it("saving the tenant settings reports the plan and the caps as stored", async () => {
    const res = await tenantPATCH(req("/t", { method: "PATCH", body: { name: "Acme", plan: "pro", limits: { maxUsers: 50, maxSites: "x", junk: 3 } } }), params({ id: "t1" })) as Response;
    expect(res.status).toBe(200);
    // The plan and caps are read back from the stored row (plan-reports.ts), not passed along.
    expect(announcePlanChange).toHaveBeenCalledWith("t1");
  });

  it("creating a tenant e-mails the invite and lands in the audit log", async () => {
    mock(createTenant).mockResolvedValue({ tenant: { id: "t9", slug: "beta", name: "Beta" }, inviteToken: "tok", inviteUrl: "https://beta.x/invite/tok" });
    const res = await createPOST(req("/c", { body: { name: "Beta", slug: "beta", adminEmail: "a@beta.co" } }), params({})) as Response;
    expect(await res.json()).toMatchObject({ emailed: true, tenant: { slug: "beta" } });
    expect(recordPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: "platform.tenant.create", tenant: { id: "t9", slug: "beta" } }));
  });
});

describe("find a user", () => {
  it("wants two characters", async () => {
    const res = await usersGET(req("/u?email=a", { method: "GET" }), params({})) as Response;
    expect(res.status).toBe(400);
    expect(findUsers).not.toHaveBeenCalled();
  });
  it("is rate-limited per operator", async () => {
    mock(requirePlatformAdmin).mockResolvedValue({ id: "op-rate", email: "r@example.com", role: "PLATFORM" });
    const codes: number[] = [];
    for (let i = 0; i < 32; i++) codes.push(((await usersGET(req("/u?email=ab", { method: "GET" }), params({}))) as Response).status);
    expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true);
    expect(codes.slice(30)).toEqual([429, 429]);
  });
});

describe("CSV", () => {
  it("is formula-safe and audited", async () => {
    mock(adminEvents).mockResolvedValue([{ tenantId: "t1", slug: "acme", tenantName: "Acme", id: "e1", timestamp: new Date("2026-12-04T10:00:00Z"), actorEmail: "+cmd@x", action: "auth.sign_in", targetType: null, targetId: null, summary: "=1+1" }]);
    const res = await exportGET(req("/e?q=x", { method: "GET" }), params({})) as Response;
    expect(res.headers.get("content-type")).toContain("text/csv");
    const text = await res.text();
    expect(text).toContain("'+cmd@x");
    expect(text).toContain("'=1+1");
    expect(recordPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: "platform.activity.export" }));
  });
});
