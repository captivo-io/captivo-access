import { withRequestTenant } from "@/lib/tenant/request";
import { requirePlatformAdmin } from "@/lib/platform/auth";
import { listTenants } from "@/lib/platform/tenants";
import { parseActivityFilter, queryActivity } from "@/lib/platform/activity";
import { PageHead } from "../../_shell/ui";
import { ActivityView, CsvButton } from "./activity-view";

export const dynamic = "force-dynamic";
export const metadata = { title: "Activity" };

export default async function ActivityPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseActivityFilter(await searchParams);
  const { tenants, rows } = await withRequestTenant(async () => {
    await requirePlatformAdmin();
    const [tenants, rows] = await Promise.all([listTenants(), queryActivity(filter)]);
    return { tenants, rows };
  });
  const options = tenants.map((t) => ({ id: t.id, name: t.name, slug: t.slug, deleted: !!t.deletedAt })).sort((a, b) => Number(a.deleted) - Number(b.deleted) || a.name.localeCompare(b.name));
  return (
    <>
      <PageHead page="activity" title="Activity" description="Admin actions (including everything the platform did to a tenant) and vendor access decisions, across every tenant." actions={<CsvButton />} />
      <ActivityView initialFilter={filter} initialRows={rows} tenants={options} />
    </>
  );
}
