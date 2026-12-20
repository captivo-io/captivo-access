import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/tenant/scope", () => ({ withTenant: (_t: unknown, fn: () => unknown) => fn() }));
const findUnique = vi.fn();
vi.mock("@/lib/db", () => ({ base: {}, db: { tenant: { findUnique: (...a: unknown[]) => findUnique(...a) } } }));

import { entitlementBody, planReportsEnabled, reportPlanToCaptivoId } from "./report-plan";
import { announcePlanChange } from "./tenants";

const SAAS = { CAPTIVO_DEPLOYMENT: "saas", CAPTIVO_ID_ISSUER: "https://id.example.test/", CAPTIVO_ID_SERVICE_SECRET: "svc-secret" };
const ok = () => vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

describe("entitlementBody", () => {
  it("is the whole ACCESS entitlement: tier, caps, no expiry", () => {
    expect(entitlementBody({ organizationId: "org1", plan: "pro", limits: { maxUsers: 50, maxConnectors: 3 } })).toEqual({
      organizationId: "org1", product: "ACCESS", plan: "pro", limits: { maxUsers: 50, maxConnectors: 3 }, expiresAt: null,
    });
  });

  it("sends null caps for an uncapped workspace, and drops anything Captivo ID would refuse", () => {
    expect(entitlementBody({ organizationId: "o", plan: "enterprise", limits: {} }).limits).toBeNull();
    expect(entitlementBody({ organizationId: "o", plan: "free", limits: { maxUsers: 0, maxSites: 1.5, maxDirectories: -2 } as never }).limits).toBeNull();
  });
});

describe("planReportsEnabled", () => {
  it("only on the hosted service with Captivo ID's address and service secret", () => {
    expect(planReportsEnabled(SAAS)).toBe(true);
    expect(planReportsEnabled({ ...SAAS, CAPTIVO_DEPLOYMENT: undefined })).toBe(false);
    expect(planReportsEnabled({ ...SAAS, CAPTIVO_ID_ISSUER: " " })).toBe(false);
    expect(planReportsEnabled({ ...SAAS, CAPTIVO_ID_SERVICE_SECRET: "" })).toBe(false);
  });
});

describe("reportPlanToCaptivoId", () => {
  it("PUTs the entitlement to Captivo ID with the service secret", async () => {
    const f = ok();
    expect(await reportPlanToCaptivoId({ organizationId: "org1", plan: "enterprise", limits: { maxSites: 100 } }, { fetch: f as never, env: SAAS })).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://id.example.test/api/entitlement");
    expect(init.method).toBe("PUT");
    expect((init.headers as Record<string, string>)["X-Captivo-Service"]).toBe("svc-secret");
    expect(JSON.parse(init.body as string)).toEqual({ organizationId: "org1", product: "ACCESS", plan: "enterprise", limits: { maxSites: 100 }, expiresAt: null });
  });

  it("sends nothing self-hosted, unconfigured, or for a tenant without an organisation", async () => {
    const f = ok();
    expect(await reportPlanToCaptivoId({ organizationId: "org1", plan: "pro", limits: {} }, { fetch: f as never, env: { ...SAAS, CAPTIVO_DEPLOYMENT: undefined } })).toBe(false);
    expect(await reportPlanToCaptivoId({ organizationId: "org1", plan: "pro", limits: {} }, { fetch: f as never, env: { ...SAAS, CAPTIVO_ID_SERVICE_SECRET: undefined } })).toBe(false);
    expect(await reportPlanToCaptivoId({ organizationId: null, plan: "pro", limits: {} }, { fetch: f as never, env: SAAS })).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("logs and resolves false on a refusal or a network failure, never throws", async () => {
    const log = vi.fn();
    const refused = vi.fn(async () => new Response("{}", { status: 404 }));
    expect(await reportPlanToCaptivoId({ organizationId: "org1", plan: "pro", limits: {} }, { fetch: refused as never, env: SAAS, log })).toBe(false);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining("HTTP 404"));
    const down = vi.fn(async () => { throw new Error("ECONNREFUSED"); });
    expect(await reportPlanToCaptivoId({ organizationId: "org1", plan: "pro", limits: {} }, { fetch: down as never, env: SAAS, log })).toBe(false);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining("ECONNREFUSED"));
    expect(log.mock.calls.join("\n")).not.toContain("svc-secret");
  });
});

describe("announcePlanChange", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env = { ...saved, ...SAAS };
    findUnique.mockReset();
  });

  it("reads the workspace's organisation and reports, without the caller waiting", async () => {
    findUnique.mockResolvedValue({ captivoOrgId: "org7" });
    const f = ok();
    vi.stubGlobal("fetch", f);
    try {
      expect(announcePlanChange("t1", "pro", { maxUsers: 5 })).toBeUndefined();
      await vi.waitFor(() => expect(f).toHaveBeenCalledTimes(1));
      expect(findUnique).toHaveBeenCalledWith({ where: { id: "t1" }, select: { captivoOrgId: true } });
      const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
      expect(JSON.parse(init.body as string)).toMatchObject({ organizationId: "org7", product: "ACCESS", plan: "pro", limits: { maxUsers: 5 } });
    } finally {
      vi.unstubAllGlobals();
      process.env = saved;
    }
  });

  it("swallows a failed lookup (logged), and reads nothing when reports are off", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    findUnique.mockRejectedValue(new Error("db down"));
    expect(() => announcePlanChange("t1", "pro", {})).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("db down")));
    findUnique.mockClear();
    process.env = { ...saved, CAPTIVO_DEPLOYMENT: undefined };
    announcePlanChange("t1", "pro", {});
    expect(findUnique).not.toHaveBeenCalled();
    warn.mockRestore();
    process.env = saved;
  });
});
