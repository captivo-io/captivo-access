import { vi, describe, it, expect, beforeEach } from "vitest";

vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (h: unknown) => h }));
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: vi.fn(() => "t_acme") }));
vi.mock("@/lib/platform/sql", () => ({ tenantStats: vi.fn(), tenantSlugByOrg: vi.fn(), tenantSlugAndName: vi.fn() }));
vi.mock("@/lib/settings/platform", () => ({ getPlatformSettings: vi.fn(async () => ({ displayTimezone: "Europe/Istanbul" })) }));
const queryRaw = vi.fn();
vi.mock("@/lib/db", () => ({ db: { $queryRaw: (...a: unknown[]) => queryRaw(...a) } }));

import { GET } from "./route";
import { getPlatformSettings } from "@/lib/settings/platform";
import { tenantStats, tenantSlugByOrg, tenantSlugAndName } from "@/lib/platform/sql";
import { currentTenantId } from "@/lib/tenant/context";
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";

const SECRET = "s".repeat(32);

function req(org: string | null, secret: string | null = SECRET) {
  const url = new URL("https://acme.cloud.example/api/center/summary");
  if (org !== null) url.searchParams.set("org", org);
  return new Request(url, { headers: secret ? { "x-captivo-service": secret } : {} });
}

describe("GET /api/center/summary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CAPTIVO_ID_SERVICE_SECRET", SECRET);
    (currentTenantId as ReturnType<typeof vi.fn>).mockReturnValue("t_acme");
    (tenantSlugAndName as ReturnType<typeof vi.fn>).mockResolvedValue({ slug: "acme", name: "Acme Ltd" });
    (tenantSlugByOrg as ReturnType<typeof vi.fn>).mockResolvedValue("acme");
    (tenantStats as ReturnType<typeof vi.fn>).mockResolvedValue(new Map([["t_acme", {
      id: "t_acme", users: 4, admins: 1, vendors: 2, sites: 3, connectors: 2, connectorsOnline: 1,
      grantsActive: 5, requestsPending: 0, auditEvents: 100, recordings: 7, recordingBytes: 1, sessions24h: 9,
      lastActivity: new Date("2026-10-20T10:00:00.000Z"),
    }]]));
    // Bucket 23 is the current hour, 0 the oldest.
    queryRaw.mockResolvedValue([{ b: 0, c: 1 }, { b: 22, c: 3 }, { b: 23, c: 2 }]);
  });

  it("answers the workspace's name and the facts the hub can label", async () => {
    const res = await GET(req("org_1") as never);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      name: "Acme Ltd",
      facts: {
        sites: 3, connectors: 2, connectorsOnline: 1, sessions24h: 9,
        activity24h: "1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,3,2",
        lastActivity: "2026-10-20T10:00:00.000Z",
      },
      timeZone: "Europe/Istanbul",
    });
  });

  it("refuses without the shared secret, and when none is configured", async () => {
    expect((await GET(req("org_1", null) as never)).status).toBe(401);
    expect((await GET(req("org_1", "wrong") as never)).status).toBe(401);
    vi.stubEnv("CAPTIVO_ID_SERVICE_SECRET", "");
    expect((await GET(req("org_1") as never)).status).toBe(401);
    expect(tenantStats).not.toHaveBeenCalled();
  });

  it("404 when the named organisation is not the one this workspace is linked to", async () => {
    (tenantSlugByOrg as ReturnType<typeof vi.fn>).mockResolvedValue("other");
    const res = await GET(req("org_1") as never);
    expect(res.status).toBe(404);
    expect(tenantStats).not.toHaveBeenCalled();
  });

  it("400 without an org; 404 on the platform host", async () => {
    expect((await GET(req(null) as never)).status).toBe(400);
    (currentTenantId as ReturnType<typeof vi.fn>).mockReturnValue(PLATFORM_TENANT_ID);
    expect((await GET(req("org_1") as never)).status).toBe(404);
  });

  it("no stats row means empty facts, not an error", async () => {
    (tenantStats as ReturnType<typeof vi.fn>).mockResolvedValue(new Map());
    const res = await GET(req("org_1") as never);
    expect(await res.json()).toEqual({ name: "Acme Ltd", facts: {}, timeZone: "Europe/Istanbul" });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("activity24h is one grouped query on Session, scoped to the workspace and the last 24 hours", async () => {
    await GET(req("org_1") as never);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = queryRaw.mock.calls[0]! as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join("?");
    expect(sql).toMatch(/FROM "Session"/);
    expect(sql).toMatch(/"tenantId" = \?/);
    expect(sql).toMatch(/"createdAt" >= \?/);
    expect(sql).toMatch(/GROUP BY 1/);
    expect(values).toContain("t_acme");
    const start = values.find((v) => v instanceof Date) as Date;
    // The window opens 23 hours before the start of the current hour.
    expect(Date.now() - start.getTime()).toBeGreaterThan(23 * 3_600_000 - 1);
    expect(Date.now() - start.getTime()).toBeLessThanOrEqual(24 * 3_600_000);
  });

  it("names the workspace's display zone, and leaves it out when there is none", async () => {
    (getPlatformSettings as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ displayTimezone: null });
    const none = await (await GET(req("org_1") as never)).json();
    expect(none).not.toHaveProperty("timeZone");
    expect(none.facts.sessions24h).toBe(9);
    (getPlatformSettings as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ displayTimezone: "Not/AZone" });
    expect(await (await GET(req("org_1") as never)).json()).not.toHaveProperty("timeZone");
  });
});
