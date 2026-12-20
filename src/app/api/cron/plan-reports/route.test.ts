import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ multi: true, enabled: true, reconcile: vi.fn(), record: vi.fn() }));
vi.mock("@/lib/tenant/enabled", () => ({ multiTenantEnabled: () => h.multi }));
vi.mock("@/lib/tenant/scope", () => ({ withTenant: (_t: unknown, fn: () => unknown) => fn() }));
vi.mock("@/lib/cron/heartbeat", () => ({ recordCronRun: h.record }));
vi.mock("@/lib/platform/report-plan", () => ({ planReportsEnabled: () => h.enabled }));
vi.mock("@/lib/platform/plan-reports", () => ({ reconcilePlanReports: h.reconcile }));

import { POST } from "./route";

const call = (auth?: string) =>
  POST(new NextRequest("http://m/api/cron/plan-reports", { method: "POST", headers: auth ? { authorization: auth } : {} }));

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = "cron-secret";
  h.multi = true;
  h.enabled = true;
  h.reconcile.mockResolvedValue({ skipped: false, candidates: 1, sent: 1, failed: 0, deferred: 0 });
});

describe("POST /api/cron/plan-reports", () => {
  it("refuses without the cron secret", async () => {
    expect((await call()).status).toBe(401);
    expect((await call("Bearer nope")).status).toBe(401);
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it("is a no-op on self-host", async () => {
    h.multi = false;
    expect(await (await call("Bearer cron-secret")).json()).toEqual({ ok: true, skipped: "single_tenant" });
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it("stamps its heartbeat and skips when Captivo ID is not configured", async () => {
    h.enabled = false;
    expect(await (await call("Bearer cron-secret")).json()).toEqual({ ok: true, skipped: "not_configured" });
    expect(h.record).toHaveBeenCalledWith("plan-reports");
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it("runs one reconcile pass", async () => {
    const res = await call("Bearer cron-secret");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, candidates: 1, sent: 1 });
    expect(h.reconcile).toHaveBeenCalledTimes(1);
  });
});
