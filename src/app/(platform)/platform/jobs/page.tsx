import { withRequestTenant } from "@/lib/tenant/request";
import { requirePlatformAdmin } from "@/lib/platform/auth";
import { activeTenantSlugs, platformSnapshot, DAILY_JOBS, STALE_DAILY_MS, STALE_HEARTBEAT_MS } from "@/lib/platform/overview";
import { listCustomDomains } from "@/lib/platform/custom-domains";
import { cronRuns } from "@/lib/platform/sql";
import { certLifeLeft, healthProblems, tenantsHealth } from "@/lib/platform/health";
import { managerVersion } from "@/lib/version";
import { PageHead } from "../../_shell/ui";
import { JobsView, type NamespaceJSON, type JobRowJSON, type DomainJSON } from "./jobs-view";

export const dynamic = "force-dynamic";
export const metadata = { title: "Jobs & provisioning" };

export default async function JobsPage() {
  const slugs = await withRequestTenant(async () => { await requirePlatformAdmin(); return activeTenantSlugs(); });
  await tenantsHealth(slugs).catch(() => null);
  const { snap, domains, runs } = await withRequestTenant(async () => {
    await requirePlatformAdmin();
    const [snap, domains, runs] = await Promise.all([platformSnapshot({ health: "peek" }), listCustomDomains().catch(() => []), cronRuns()]);
    return { snap, domains, runs };
  });
  const now = Date.now();
  const live = snap.tenants.filter((t) => !t.deletedAt);
  const active = live.filter((t) => t.status === "ACTIVE");
  const namespaces: NamespaceJSON[] = active.map((t) => ({
    id: t.id, slug: t.slug, name: t.name,
    host: t.health?.host ?? null, addresses: t.health?.dnsAddresses ?? [], dns: t.health?.dns ?? null, cert: t.health?.cert ?? null,
    certExpiresAt: t.health?.certExpiresAt?.toISOString() ?? null, certDaysLeft: t.health?.certDaysLeft ?? null,
    certLifeLeft: t.health ? certLifeLeft(t.health, now) : null, problems: t.health ? healthProblems(t.health) : [],
  }));
  const ran = (id: string, job: string) => runs.find((r) => r.tenantId === id && r.job === job)?.ranAt ?? null;
  const jobs: JobRowJSON[] = live.map((t) => ({
    id: t.id, slug: t.slug, name: t.name, suspended: t.status !== "ACTIVE",
    siteHealth: ran(t.id, "site-health") ? new Date(ran(t.id, "site-health")!).toISOString() : null,
    daily: DAILY_JOBS.map((j) => { const d = ran(t.id, j); return d ? new Date(d).toISOString() : null; }),
  }));
  const customDomains: DomainJSON[] = domains.map((d) => ({ siteId: d.siteId, hostname: d.hostname, tenantSlug: d.slug, tenantName: d.tenantName, siteName: d.siteName, verified: !!d.verifiedAt, probeOk: d.probeOk }));
  return (
    <>
      <PageHead page="jobs" title="Jobs & provisioning" description="Background jobs per tenant, the platform-level maintenance job, and whether each tenant’s DNS namespace and certificate are in place." />
      <JobsView
        heartbeatAt={snap.scheduler.heartbeatAt?.toISOString() ?? null}
        opsAt={snap.scheduler.opsAt?.toISOString() ?? null}
        version={managerVersion()}
        namespaces={namespaces}
        jobs={jobs}
        domains={customDomains}
        windows={{ heartbeat: STALE_HEARTBEAT_MS, daily: STALE_DAILY_MS }}
      />
    </>
  );
}
