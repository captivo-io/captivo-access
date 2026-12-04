import { describe, it, expect, vi, beforeEach } from "vitest";

const multiTenant = vi.fn();
const envelope = vi.fn();
const tenantRow = vi.fn();
const counts = { connector: vi.fn(), site: vi.fn(), user: vi.fn(), directory: vi.fn() };

vi.mock("@/lib/tenant/enabled", () => ({ multiTenantEnabled: () => multiTenant() }));
vi.mock("@/lib/tenant/envelope", () => ({ tenantEnvelope: () => envelope(), capabilityAllowed: async (k: string) => k === "recording" }));
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => "t1" }));
vi.mock("@/lib/db", () => ({
  db: {
    tenant: { findUnique: () => tenantRow() },
    connector: { count: () => counts.connector() },
    site: { count: () => counts.site() },
    user: { count: () => counts.user() },
    directory: { count: () => counts.directory() },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  multiTenant.mockReturnValue(true);
  envelope.mockResolvedValue({ limits: { maxConnectors: 1, maxSites: 5 }, capabilities: {} });
  tenantRow.mockResolvedValue({ plan: "free", name: "Acme" });
  counts.connector.mockResolvedValue(0);
  counts.site.mockResolvedValue(4);
});

describe("plan badge", () => {
  it("is hidden on a self-hosted installation, before any lookup", async () => {
    multiTenant.mockReturnValue(false);
    const { loadPlanBadge, loadPlanPage } = await import("./plan-summary-data");
    expect(await loadPlanBadge("ADMIN")).toBeNull();
    expect(await loadPlanPage("ADMIN")).toBeNull();
    expect(tenantRow).not.toHaveBeenCalled();
    expect(envelope).not.toHaveBeenCalled();
  });

  it("is hidden for a plan name it does not know", async () => {
    tenantRow.mockResolvedValue({ plan: "trial", name: "Acme" });
    const { loadPlanBadge } = await import("./plan-summary-data");
    expect(await loadPlanBadge("ADMIN")).toBeNull();
  });

  it("carries the amber dot for an admin at 80% (4 of 5 resources)", async () => {
    const { loadPlanBadge } = await import("./plan-summary-data");
    expect(await loadPlanBadge("ADMIN")).toEqual({ plan: "free", dot: "warn" });
  });

  it("carries the red dot for an admin at a cap", async () => {
    counts.connector.mockResolvedValue(1);
    const { loadPlanBadge } = await import("./plan-summary-data");
    expect(await loadPlanBadge("ADMIN")).toEqual({ plan: "free", dot: "limit" });
  });

  it("shows only the plan name to other roles, and never counts for them", async () => {
    const { loadPlanBadge } = await import("./plan-summary-data");
    for (const role of ["OPERATOR", "AUDITOR", "STAFF", "VENDOR"] as const) {
      expect(await loadPlanBadge(role)).toEqual({ plan: "free", dot: null });
    }
    expect(envelope).not.toHaveBeenCalled();
    expect(counts.site).not.toHaveBeenCalled();
  });
});

describe("Your plan page", () => {
  it("gives an admin the bars", async () => {
    const { loadPlanPage } = await import("./plan-summary-data");
    const p = await loadPlanPage("ADMIN");
    expect(p?.usage?.rows.map((r) => [r.key, r.used, r.max])).toEqual([["maxConnectors", 0, 1], ["maxSites", 4, 5]]);
    expect(p?.capabilities).toEqual(["Session recording"]);
  });

  it("gives a non-admin no usage at all", async () => {
    const { loadPlanPage } = await import("./plan-summary-data");
    const p = await loadPlanPage("STAFF");
    expect(p?.plan).toBe("free");
    expect(p?.usage).toBeNull();
    expect(counts.site).not.toHaveBeenCalled();
    expect(counts.connector).not.toHaveBeenCalled();
  });
});
