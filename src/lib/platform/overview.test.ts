import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/platform/tenants", () => ({ listTenants: vi.fn(), PURGE_AFTER_DAYS: 30 }));
vi.mock("@/lib/platform/sql", () => ({}));

import { deriveAlerts, platformStatus, schedulerState, sinceText, totalsOf, type TenantRow } from "./overview";
import type { TenantHealth } from "./health";

const NOW = new Date("2026-12-04T12:00:00Z").getTime();
const ago = (ms: number) => new Date(NOW - ms);
const okHealth = (slug: string): TenantHealth => ({ slug, host: `probe.${slug}.x`, dns: "ok", dnsAddresses: ["1.2.3.4"], cert: "ok", certExpiresAt: new Date(NOW + 60 * 86_400_000), certIssuedAt: new Date(NOW - 30 * 86_400_000), certDaysLeft: 60, checkedAt: new Date(NOW) });
function row(p: Partial<TenantRow> & { id: string }): TenantRow {
  return {
    slug: p.id, name: p.id, status: "ACTIVE", createdAt: ago(90 * 86_400_000), adminCount: 1, plan: "free", trialEndsAt: null, deletedAt: null, limits: {}, capabilities: {}, notes: null, updatedAt: ago(0),
    stats: { id: p.id, users: 1, admins: 1, vendors: 0, sites: 2, connectors: 3, connectorsOnline: 3, grantsActive: 0, requestsPending: 0, auditEvents: 0, recordings: 0, recordingBytes: 0, sessions24h: 0, lastActivity: null },
    health: okHealth(p.id), cron: { heartbeatAt: ago(60_000), stale: false }, offline: [], problems: [], ...p,
  };
}
const runs = [{ tenantId: "a", slug: "a", job: "site-health", ranAt: ago(60_000) }, { tenantId: "platform", slug: "platform", job: "platform-ops", ranAt: ago(3600_000) }];

describe("sinceText", () => {
  it("speaks in minutes, hours, then days", () => {
    expect(sinceText(ago(5 * 60_000), NOW)).toBe("5 minutes");
    expect(sinceText(ago(3 * 3600_000), NOW)).toBe("3 hours");
    expect(sinceText(ago(3 * 86_400_000), NOW)).toBe("3 days");
    expect(sinceText(null, NOW)).toBeNull();
  });
});

describe("deriveAlerts", () => {
  it("is empty when everything is fine, and the status is green", () => {
    const rows = [row({ id: "a" })];
    const sched = schedulerState(runs, NOW);
    const alerts = deriveAlerts(rows, runs, sched, NOW);
    expect(alerts).toEqual([]);
    const s = platformStatus({ tenants: rows, alerts, totals: totalsOf(rows), scheduler: sched, probed: true }, { active: 1, withoutPasskey: 0 }, NOW);
    expect(s.level).toBe("ok");
    expect(s.headline).toBe("All systems operational.");
  });

  it("names offline connectors and since when, even when not all are down", () => {
    const rows = [row({ id: "a", stats: { ...row({ id: "a" }).stats!, connectorsOnline: 2 }, offline: [{ name: "LAB Connector", lastSeenAt: ago(3 * 86_400_000) }] })];
    const alerts = deriveAlerts(rows, runs, schedulerState(runs, NOW), NOW);
    expect(alerts).toEqual([expect.objectContaining({ level: "warn", kind: "connectors_offline", text: "1 of 3 connectors offline (LAB Connector, 3 days)" })]);
  });

  it("raises one platform alert for a dead scheduler instead of one per tenant", () => {
    const stale = [{ tenantId: "a", slug: "a", job: "site-health", ranAt: ago(3600_000) }, runs[1]];
    const rows = [row({ id: "a", cron: { heartbeatAt: ago(3600_000), stale: true } }), row({ id: "b", cron: { heartbeatAt: null, stale: true } })];
    const sched = schedulerState(stale, NOW);
    const alerts = deriveAlerts(rows, stale, sched, NOW);
    expect(alerts.filter((a) => a.kind === "scheduler")).toHaveLength(1);
    expect(alerts.filter((a) => a.kind === "cron_stale")).toHaveLength(0);
    const s = platformStatus({ tenants: rows, alerts, totals: totalsOf(rows), scheduler: sched, probed: true }, { active: 1, withoutPasskey: 0 }, NOW);
    expect(s.level).toBe("bad");
  });

  it("counts suspended tenants and expiring certificates as things to look at, deletions not", () => {
    const rows = [
      row({ id: "s", status: "SUSPENDED" }),
      row({ id: "d", deletedAt: ago(16 * 86_400_000) }),
      row({ id: "c", health: { ...okHealth("c"), cert: "expiring", certDaysLeft: 9 } }),
    ];
    const sched = schedulerState(runs, NOW);
    const alerts = deriveAlerts(rows, runs, sched, NOW);
    expect(alerts.map((a) => a.kind).sort()).toEqual(["cert_expiring", "deleted", "suspended"]);
    expect(alerts.find((a) => a.kind === "deleted")?.text).toBe("Deleted — purged in 14 days");
    const s = platformStatus({ tenants: rows, alerts, totals: totalsOf(rows), scheduler: sched, probed: true }, { active: 2, withoutPasskey: 1 }, NOW);
    expect(s.level).toBe("warn");
    expect(s.headline).toBe("Running, with 2 things to look at.");
    expect(s.checks.find((c) => c.key === "operators")).toMatchObject({ value: "2 active · 1 without passkey", state: "warn" });
  });

  it("warns when the platform ops job has not run in its window", () => {
    const old = [runs[0], { ...runs[1], ranAt: ago(30 * 3600_000) }];
    expect(deriveAlerts([row({ id: "a" })], old, schedulerState(old, NOW), NOW)).toEqual([expect.objectContaining({ kind: "platform_ops", level: "warn" })]);
  });
});
