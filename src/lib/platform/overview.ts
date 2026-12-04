import { listTenants, PURGE_AFTER_DAYS, type PlatformTenant } from "@/lib/platform/tenants";
import { tenantStats, cronRuns, offlineConnectors, adminEvents, accessEvents, type TenantStats, type CronRunRow, type OfflineConnectorRow } from "@/lib/platform/sql";
import { tenantsHealth, peekHealth, healthProblems, type TenantHealth } from "@/lib/platform/health";
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";

export type AlertLevel = "info" | "warn" | "danger";
export interface PlatformAlert {
  level: AlertLevel;
  kind: string;
  tenant?: { id: string; slug: string; name: string };
  text: string;
  href?: string;
}

export const STALE_HEARTBEAT_MS = 20 * 60_000; // site-health runs every 5 min
export const STALE_DAILY_MS = 26 * 3600_000;
export const DAILY_JOBS = ["audit-retention", "recording-retention", "audit-anchor"] as const;

export interface TenantRow extends PlatformTenant {
  stats: TenantStats | null;
  health: TenantHealth | null;
  cron: { heartbeatAt: Date | null; stale: boolean };
  offline: { name: string; lastSeenAt: Date | null }[];
  problems: string[];
}

export interface SchedulerState {
  /** Latest site-health run in any tenant: the scheduler's heartbeat. */
  heartbeatAt: Date | null;
  heartbeatStale: boolean;
  /** Latest platform-ops run (platform tenant). */
  opsAt: Date | null;
  opsStale: boolean;
}

/** "3 days", "5 hours", "12 minutes": how long ago, for alert texts. Pure. */
export function sinceText(d: Date | null, now: number): string | null {
  if (!d) return null;
  const m = Math.max(0, Math.floor((now - d.getTime()) / 60_000));
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? "" : "s"}`;
  const days = Math.floor(h / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

export function schedulerState(runs: CronRunRow[], now: number): SchedulerState {
  let heartbeatAt: Date | null = null;
  let opsAt: Date | null = null;
  for (const r of runs) {
    const at = new Date(r.ranAt);
    if (r.job === "site-health" && (!heartbeatAt || at > heartbeatAt)) heartbeatAt = at;
    if (r.job === "platform-ops" && r.tenantId === PLATFORM_TENANT_ID) opsAt = at;
  }
  return {
    heartbeatAt,
    heartbeatStale: !heartbeatAt || now - heartbeatAt.getTime() > STALE_HEARTBEAT_MS,
    opsAt,
    opsStale: !opsAt || now - opsAt.getTime() > STALE_DAILY_MS,
  };
}

/**
 * Every alert the console shows, from real conditions only. Pure, so each rule
 * is tested on its own. A scheduler that is down is ONE platform alert: every
 * tenant's heartbeat is then stale too, and listing each of them would bury the
 * cause under its symptoms.
 */
export function deriveAlerts(rows: TenantRow[], runs: CronRunRow[], sched: SchedulerState, now: number): PlatformAlert[] {
  const alerts: PlatformAlert[] = [];
  const anyLive = rows.some((t) => !t.deletedAt && t.status === "ACTIVE");
  if (anyLive && sched.heartbeatStale) {
    const since = sinceText(sched.heartbeatAt, now);
    alerts.push({ level: "danger", kind: "scheduler", text: since ? `Scheduler: no site-health run for ${since}` : "Scheduler: site-health has never run", href: "/platform/jobs" });
  }
  if (sched.opsStale) {
    const since = sinceText(sched.opsAt, now);
    alerts.push({ level: "warn", kind: "platform_ops", text: since ? `Platform ops job last ran ${since} ago` : "Platform ops job has not run yet", href: "/platform/jobs" });
  }
  for (const t of rows) {
    const ref = { id: t.id, slug: t.slug, name: t.name };
    if (t.deletedAt) {
      const days = Math.max(0, PURGE_AFTER_DAYS - Math.floor((now - t.deletedAt.getTime()) / 86_400_000));
      alerts.push({ level: "info", kind: "deleted", tenant: ref, text: `Deleted — purged in ${days} day${days === 1 ? "" : "s"}` });
      continue;
    }
    if (t.status === "SUSPENDED") {
      alerts.push({ level: "info", kind: "suspended", tenant: ref, text: "Suspended — its users cannot sign in" });
      continue;
    }
    if (t.health) {
      for (const p of healthProblems(t.health)) {
        alerts.push({ level: t.health.cert === "expiring" && t.health.dns === "ok" ? "warn" : "danger", kind: t.health.cert === "expiring" ? "cert_expiring" : "provisioning", tenant: ref, text: p, href: "/platform/jobs" });
      }
    }
    if (t.cron.stale && !sched.heartbeatStale) {
      alerts.push({ level: "warn", kind: "cron_stale", tenant: ref, text: t.cron.heartbeatAt ? "Background jobs stale (no heartbeat in 20 min)" : "Background jobs never ran", href: "/platform/jobs" });
    }
    for (const job of DAILY_JOBS) {
      const r = runs.find((x) => x.tenantId === t.id && x.job === job);
      if (r && now - new Date(r.ranAt).getTime() > STALE_DAILY_MS) {
        alerts.push({ level: "warn", kind: "cron_daily_stale", tenant: ref, text: `${job} last ran ${sinceText(new Date(r.ranAt), now)} ago`, href: "/platform/jobs" });
      }
    }
    if (t.offline.length > 0) {
      const total = t.stats?.connectors ?? t.offline.length;
      const oldest = t.offline.reduce<Date | null>((a, c) => (c.lastSeenAt && (!a || c.lastSeenAt < a) ? c.lastSeenAt : a), null);
      const names = t.offline.slice(0, 3).map((c) => c.name).join(", ") + (t.offline.length > 3 ? ` and ${t.offline.length - 3} more` : "");
      const since = sinceText(oldest, now);
      const allDown = t.offline.length >= total && (t.stats?.sites ?? 0) > 0;
      alerts.push({
        level: allDown ? "danger" : "warn",
        kind: "connectors_offline",
        tenant: ref,
        text: `${t.offline.length} of ${total} connector${total === 1 ? "" : "s"} offline (${names}${since ? `, ${since}` : ""})`,
      });
    }
  }
  const order: Record<AlertLevel, number> = { danger: 0, warn: 1, info: 2 };
  return alerts.sort((a, b) => order[a.level] - order[b.level]);
}

export interface PlatformSnapshot { tenants: TenantRow[]; alerts: PlatformAlert[]; totals: Totals; scheduler: SchedulerState; probed: boolean }

/**
 * One pass that every platform page builds on: tenants joined with their stats,
 * provisioning health, cron heartbeat and offline connectors, plus the alerts.
 * `health: "probe"` asks DNS and TLS (cached a minute); "peek" uses whatever was
 * last probed and never waits on the network (the layout's badge).
 */
export async function platformSnapshot(opts: { health?: "probe" | "peek" } = {}): Promise<PlatformSnapshot> {
  const [tenants, stats, runs, offline] = await Promise.all([listTenants(), tenantStats(), cronRuns(), offlineConnectors().catch((): OfflineConnectorRow[] => [])]);
  const activeSlugs = tenants.filter((t) => !t.deletedAt && t.status === "ACTIVE").map((t) => t.slug);
  const mode = opts.health ?? "probe";
  const health = mode === "peek" ? peekHealth(activeSlugs) : await tenantsHealth(activeSlugs);
  const now = Date.now();

  const rows: TenantRow[] = tenants.map((t) => {
    const hb = runs.find((r) => r.tenantId === t.id && r.job === "site-health")?.ranAt ?? null;
    const isNew = now - t.createdAt.getTime() < STALE_HEARTBEAT_MS;
    const stale = t.status === "ACTIVE" && !t.deletedAt && !isNew && (hb === null || now - new Date(hb).getTime() > STALE_HEARTBEAT_MS);
    const h = health.get(t.slug) ?? null;
    const problems = h ? healthProblems(h) : [];
    if (stale) problems.push("background jobs not running");
    const off = offline.filter((c) => c.tenantId === t.id).map((c) => ({ name: c.name, lastSeenAt: c.lastSeenAt }));
    return { ...t, stats: stats.get(t.id) ?? null, health: h, cron: { heartbeatAt: hb ? new Date(hb) : null, stale }, offline: off, problems };
  });
  const scheduler = schedulerState(runs, now);
  return { tenants: rows, alerts: deriveAlerts(rows, runs, scheduler, now), totals: totalsOf(rows), scheduler, probed: mode === "probe" };
}

export interface Totals {
  tenants: number; active: number; suspended: number; deleted: number;
  users: number; vendors: number; sessions24h: number; connectors: number; connectorsOnline: number;
  sites: number; grantsActive: number; requestsPending: number; recordings: number; recordingBytes: number; auditEvents: number;
}
export function totalsOf(rows: TenantRow[]): Totals {
  const t: Totals = { tenants: 0, active: 0, suspended: 0, deleted: 0, users: 0, vendors: 0, sessions24h: 0, connectors: 0, connectorsOnline: 0, sites: 0, grantsActive: 0, requestsPending: 0, recordings: 0, recordingBytes: 0, auditEvents: 0 };
  for (const r of rows) {
    if (r.deletedAt) { t.deleted++; continue; }
    t.tenants++;
    if (r.status === "ACTIVE") t.active++; else t.suspended++;
    if (r.stats) {
      t.users += r.stats.users; t.vendors += r.stats.vendors; t.sessions24h += r.stats.sessions24h; t.connectors += r.stats.connectors;
      t.connectorsOnline += r.stats.connectorsOnline; t.sites += r.stats.sites; t.grantsActive += r.stats.grantsActive; t.requestsPending += r.stats.requestsPending;
      t.recordings += r.stats.recordings; t.recordingBytes += r.stats.recordingBytes; t.auditEvents += r.stats.auditEvents;
    }
  }
  return t;
}

// ---- the status card ----

export interface PlatformCheck { key: "scheduler" | "ops" | "dns" | "connectors" | "operators"; label: string; value: string; state: "ok" | "warn" | "bad"; href: string }
export interface PlatformStatus { level: "ok" | "warn" | "bad"; headline: string; detail: string; things: number; checks: PlatformCheck[] }
export interface OperatorSummary { active: number; withoutPasskey: number }

function ago(d: Date | null, now: number): string {
  if (!d) return "never";
  const s = Math.max(0, Math.floor((now - d.getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

/**
 * The sentence at the top of Overview and its five checks. Green only when no
 * alert other than a deletion notice is open; red when anything is down (a dead
 * scheduler, a namespace that does not resolve or is not covered); amber for the
 * rest. Pure.
 */
export function platformStatus(snap: Pick<PlatformSnapshot, "tenants" | "alerts" | "totals" | "scheduler" | "probed">, ops: OperatorSummary, now: number): PlatformStatus {
  const things = snap.alerts.filter((a) => a.kind !== "deleted").length;
  const bad = snap.alerts.some((a) => a.level === "danger");
  const level: PlatformStatus["level"] = bad ? "bad" : things > 0 ? "warn" : "ok";
  const probedRows = snap.tenants.filter((t) => !t.deletedAt && t.status === "ACTIVE");
  const withHealth = probedRows.filter((t) => t.health);
  const healthy = withHealth.filter((t) => t.health && healthProblems(t.health).length === 0).length;
  const dnsBroken = withHealth.some((t) => t.health && (t.health.dns !== "ok" || ["missing", "mismatch", "error"].includes(t.health.cert)));
  const n = (k: number, w: string) => `${k} ${w}${k === 1 ? "" : "s"}`;
  const headline = level === "ok" ? "All systems operational." : level === "warn" ? `Running, with ${n(things, "thing")} to look at.` : `Not everything is running: ${n(things, "thing")} to look at.`;
  const detail =
    probedRows.length === 0 ? "No active tenant to probe yet."
    : withHealth.length < probedRows.length ? `${withHealth.length} of ${probedRows.length} tenant namespaces probed so far.`
    : healthy === probedRows.length ? `All ${probedRows.length} tenant namespace${probedRows.length === 1 ? " resolves and is" : "s resolve and are"} covered by the certificate.`
    : `${probedRows.length - healthy} of ${probedRows.length} tenant namespaces have a DNS or certificate problem.`;
  const t = snap.totals;
  const checks: PlatformCheck[] = [
    { key: "scheduler", label: "Scheduler", value: ago(snap.scheduler.heartbeatAt, now), state: snap.scheduler.heartbeatStale && probedRows.length > 0 ? "bad" : snap.scheduler.heartbeatStale ? "warn" : "ok", href: "/platform/jobs" },
    { key: "ops", label: "Platform ops job", value: ago(snap.scheduler.opsAt, now), state: snap.scheduler.opsStale ? "warn" : "ok", href: "/platform/jobs" },
    { key: "dns", label: "DNS and TLS", value: probedRows.length ? `${healthy}/${probedRows.length} tenants` : "no tenants", state: dnsBroken ? "bad" : healthy < withHealth.length ? "warn" : "ok", href: "/platform/jobs" },
    { key: "connectors", label: "Connectors", value: t.connectors ? `${t.connectorsOnline}/${t.connectors} online` : "none yet", state: t.connectorsOnline < t.connectors ? "warn" : "ok", href: "/platform/tenants?status=problems" },
    { key: "operators", label: "Operators", value: `${ops.active} active${ops.withoutPasskey ? ` · ${ops.withoutPasskey === ops.active ? "no" : `${ops.withoutPasskey} without`} passkey` : ""}`, state: ops.withoutPasskey > 0 || ops.active === 0 ? "warn" : "ok", href: "/platform/admins" },
  ];
  return { level, headline, detail, things, checks };
}

// Cheap variant for the layout badge and the sidebar (no DNS/TLS probes).
export async function platformAlerts(): Promise<PlatformAlert[]> {
  return (await platformSnapshot({ health: "peek" })).alerts;
}

export async function recentActivity(admin = 7, access = 5) {
  const [a, b] = await Promise.all([adminEvents(admin, null, null), accessEvents(access, null, null)]);
  return { admin: a, access: b };
}

/** Active tenants' slugs: what a page probes (outside its database scope) before reading the snapshot. */
export async function activeTenantSlugs(): Promise<string[]> {
  return (await listTenants()).filter((t) => !t.deletedAt && t.status === "ACTIVE").map((t) => t.slug);
}
