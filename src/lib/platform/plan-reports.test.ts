import { describe, it, expect, vi, beforeEach } from "vitest";

const queryRaw = vi.fn();
const executeRaw = vi.fn();
vi.mock("@/lib/db", () => ({
  base: {
    $queryRawUnsafe: (...a: unknown[]) => queryRaw(...a),
    $executeRawUnsafe: (...a: unknown[]) => executeRaw(...a),
  },
}));

import { announcePlanReport, reconcilePlanReports, sendPlanReportNow } from "./plan-reports";

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, captivoOrgId: `corg-${id}`, plan: "pro", limits: { maxUsers: 50, junk: 3 }, generation: 4, attempts: 0, ...extra,
});
const on = () => true;

beforeEach(() => {
  vi.clearAllMocks();
  queryRaw.mockResolvedValue([]);
  executeRaw.mockResolvedValue(1);
});

describe("sendPlanReportNow", () => {
  it("reads the one workspace through the due function, sends its stored plan and records the generation", async () => {
    queryRaw.mockResolvedValue([row("t1")]);
    const put = vi.fn(async () => ({ ok: true as const }));
    expect(await sendPlanReportNow("t1", { put, enabled: on })).toBe("sent");
    expect(queryRaw).toHaveBeenCalledWith("SELECT * FROM platform_plan_report_due($1::int, $2)", 1, "t1");
    expect(put).toHaveBeenCalledWith({ organizationId: "corg-t1", plan: "pro", limits: { maxUsers: 50 } });
    expect(executeRaw).toHaveBeenCalledWith("SELECT platform_plan_report_sent($1, $2::int)", "t1", 4);
  });

  it("records a failure with its reason code for the generation it read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    queryRaw.mockResolvedValue([row("t1", { attempts: 2 })]);
    const put = vi.fn(async () => ({ ok: false as const, error: "http-503" }));
    expect(await sendPlanReportNow("t1", { put, enabled: on })).toBe("failed");
    expect(executeRaw).toHaveBeenCalledWith("SELECT platform_plan_report_failed($1, $2::int, $3)", "t1", 4, "http-503");
  });

  it("does nothing when reports are off (self-hosted, Captivo ID not configured)", async () => {
    const put = vi.fn();
    expect(await sendPlanReportNow("t1", { put, enabled: () => false })).toBe("skipped");
    expect(queryRaw).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("skips a workspace that is not linked or is deleted (the due function returns no row)", async () => {
    const put = vi.fn();
    expect(await sendPlanReportNow("t1", { put, enabled: on })).toBe("skipped");
    expect(put).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("reads an unknown stored plan as free", async () => {
    queryRaw.mockResolvedValue([row("t1", { plan: "standard", limits: null })]);
    const put = vi.fn(async () => ({ ok: true as const }));
    await sendPlanReportNow("t1", { put, enabled: on });
    expect(put).toHaveBeenCalledWith({ organizationId: "corg-t1", plan: "free", limits: {} });
  });
});

describe("reconcilePlanReports", () => {
  it("is a no-op when reports are off", async () => {
    expect(await reconcilePlanReports({ enabled: () => false })).toEqual({ skipped: true, candidates: 0, sent: 0, failed: 0, deferred: 0 });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("sends every due workspace and counts the outcomes in one log line", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    queryRaw.mockResolvedValue([row("a"), row("b"), row("c")]);
    const put = vi.fn(async (r: { organizationId: string | null }) =>
      r.organizationId === "corg-b" ? { ok: false as const, error: "unreachable" } : { ok: true as const });
    const r = await reconcilePlanReports({ put, enabled: on, limit: 50 });
    expect(queryRaw).toHaveBeenCalledWith("SELECT * FROM platform_plan_report_due($1::int, $2)", 50, null);
    expect(r).toEqual({ skipped: false, candidates: 3, sent: 2, failed: 1, deferred: 0 });
    expect(log).toHaveBeenCalledWith("plan reports to Captivo ID reconciled: candidates=3 sent=2 failed=1 deferred=0");
  });

  it("stops starting sends when the time budget is spent", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    queryRaw.mockResolvedValue([row("a"), row("b"), row("c")]);
    let t = 0;
    const put = vi.fn(async () => ({ ok: true as const }));
    const r = await reconcilePlanReports({ put, enabled: on, budgetMs: 1500, clock: () => (t += 1000) });
    expect(r.deferred).toBeGreaterThan(0);
    expect(r.sent + r.deferred).toBe(3);
  });
});

describe("announcePlanReport", () => {
  const saved = { ...process.env };
  it("never throws into the caller and reads nothing when reports are off", async () => {
    process.env = { ...saved, CAPTIVO_DEPLOYMENT: undefined };
    expect(() => announcePlanReport("t1")).not.toThrow();
    expect(queryRaw).not.toHaveBeenCalled();
    process.env = saved;
  });

  it("swallows a database failure (logged) when reports are on", async () => {
    process.env = { ...saved, CAPTIVO_DEPLOYMENT: "saas", CAPTIVO_ID_ISSUER: "https://id.example.test", CAPTIVO_ID_SERVICE_SECRET: "svc-secret" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    queryRaw.mockRejectedValue(new Error("db down"));
    expect(() => announcePlanReport("t1")).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("db down")));
    expect(warn.mock.calls.join("\n")).not.toContain("svc-secret");
    process.env = saved;
  });
});
