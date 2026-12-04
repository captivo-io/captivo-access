// What the tenant drawer shows: one tenant's numbers, health, background jobs,
// offline connectors and newest admin events, shaped for JSON.
import { getTenant, PURGE_AFTER_DAYS } from "@/lib/platform/tenants";
import { tenantStats, cronRuns, offlineConnectors, adminEvents } from "@/lib/platform/sql";
import { certLifeLeft, healthProblems, type TenantHealth } from "@/lib/platform/health";
import { consoleDomain } from "@/lib/tenant/console-domain";
import { DAILY_JOBS } from "@/lib/platform/overview";

export interface TenantSummary {
  id: string; slug: string; name: string; plan: string; status: string; createdAt: string;
  deletedAt: string | null; purgeInDays: number | null; consoleUrl: string | null;
  stats: { users: number; admins: number; vendors: number; sites: number; connectors: number; connectorsOnline: number; sessions24h: number; lastActivity: string | null };
  health: null | { host: string; dns: string; addresses: string[]; cert: string; certExpiresAt: string | null; certDaysLeft: number | null; certLifeLeft: number | null; problems: string[] };
  jobs: { siteHealth: string | null; daily: { job: string; ranAt: string | null }[] };
  offline: { name: string; lastSeenAt: string | null }[];
  recent: { id: string; at: string; actor: string; action: string; summary: string }[];
}

/**
 * `health` is probed by the caller, outside the database scope (see
 * platformSplitRoute); null for a suspended or deleted tenant, which is not probed.
 */
export async function tenantSummary(id: string, health: TenantHealth | null, now: number = Date.now()): Promise<TenantSummary | null> {
  const t = await getTenant(id);
  if (!t) return null;
  const [stats, runs, offline, recent] = await Promise.all([
    tenantStats().then((m) => m.get(id) ?? null),
    cronRuns().then((r) => r.filter((x) => x.tenantId === id)),
    offlineConnectors().then((r) => r.filter((x) => x.tenantId === id)).catch(() => []),
    adminEvents(4, id, null),
  ]);
  const domain = consoleDomain();
  const at = (job: string) => runs.find((r) => r.job === job)?.ranAt ?? null;
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return {
    id: t.id, slug: t.slug, name: t.name, plan: t.plan, status: t.status, createdAt: t.createdAt.toISOString(),
    deletedAt: iso(t.deletedAt),
    purgeInDays: t.deletedAt ? Math.max(0, PURGE_AFTER_DAYS - Math.floor((now - t.deletedAt.getTime()) / 86_400_000)) : null,
    consoleUrl: domain ? `https://${t.slug}.${domain}` : null,
    stats: {
      users: stats?.users ?? 0, admins: stats?.admins ?? 0, vendors: stats?.vendors ?? 0, sites: stats?.sites ?? 0,
      connectors: stats?.connectors ?? 0, connectorsOnline: stats?.connectorsOnline ?? 0, sessions24h: stats?.sessions24h ?? 0,
      lastActivity: iso(stats?.lastActivity ?? null),
    },
    health: health
      ? {
          host: health.host, dns: health.dns, addresses: health.dnsAddresses, cert: health.cert,
          certExpiresAt: iso(health.certExpiresAt), certDaysLeft: health.certDaysLeft, certLifeLeft: certLifeLeft(health, now), problems: healthProblems(health),
        }
      : null,
    jobs: { siteHealth: iso(at("site-health")), daily: DAILY_JOBS.map((job) => ({ job, ranAt: iso(at(job)) })) },
    offline: offline.map((c) => ({ name: c.name, lastSeenAt: iso(c.lastSeenAt) })),
    recent: recent.map((e) => ({ id: e.id, at: new Date(e.timestamp).toISOString(), actor: e.actorEmail ?? "system", action: e.action, summary: e.summary })),
  };
}
