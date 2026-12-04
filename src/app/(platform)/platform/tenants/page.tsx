import { withRequestTenant } from "@/lib/tenant/request";
import { requirePlatformAdmin } from "@/lib/platform/auth";
import { activeTenantSlugs, platformSnapshot } from "@/lib/platform/overview";
import { tenantsHealth } from "@/lib/platform/health";
import { PageHead } from "../../_shell/ui";
import { NewTenantButton } from "../overview-view";
import { TenantsTable, type TenantRowJSON } from "./tenants-table";
import { UserSearch } from "./user-search";

export const dynamic = "force-dynamic";
export const metadata = { title: "Tenants" };

export default async function TenantsPage({ searchParams }: { searchParams: Promise<{ status?: string; q?: string; page?: string }> }) {
  const sp = await searchParams;
  const slugs = await withRequestTenant(async () => { await requirePlatformAdmin(); return activeTenantSlugs(); });
  await tenantsHealth(slugs).catch(() => null);
  const snap = await withRequestTenant(async () => {
    await requirePlatformAdmin();
    return platformSnapshot({ health: "peek" });
  });
  const rows: TenantRowJSON[] = snap.tenants.map((t) => ({
    id: t.id, slug: t.slug, name: t.name, status: t.status, plan: t.plan,
    deletedAt: t.deletedAt?.toISOString() ?? null, createdAt: t.createdAt.toISOString(),
    users: t.stats?.users ?? 0, admins: t.stats?.admins ?? 0, sites: t.stats?.sites ?? 0, connectors: t.stats?.connectors ?? 0, connectorsOnline: t.stats?.connectorsOnline ?? 0,
    requestsPending: t.stats?.requestsPending ?? 0, lastActivity: t.stats?.lastActivity?.toISOString() ?? null,
    dns: t.health?.dns ?? null, cert: t.health?.cert ?? null, cronStale: t.cron.stale, problems: [...t.problems, ...(t.offline.length ? [`${t.offline.length} connector${t.offline.length === 1 ? "" : "s"} offline`] : [])],
  }));
  return (
    <>
      <PageHead page="tenants" title="Tenants" description="Every organisation on this platform. Open one to see its users, resources, activity and health, or to act on it." actions={<NewTenantButton />} />
      <TenantsTable rows={rows} initial={{ status: sp.status ?? "all", q: sp.q ?? "", page: Number(sp.page) || 1 }} />
      <UserSearch />
    </>
  );
}
