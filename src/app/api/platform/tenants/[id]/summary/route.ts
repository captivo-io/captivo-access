import { NextResponse } from "next/server";
import { platformSplitRoute } from "@/lib/platform/route";
import { listTenants } from "@/lib/platform/tenants";
import { tenantHealth } from "@/lib/platform/health";
import { tenantSummary } from "@/lib/platform/tenant-summary";

export const dynamic = "force-dynamic";

// The tenant drawer's data: numbers, health, jobs, offline connectors, newest
// admin events. The DNS/TLS probe (cached a minute) runs outside the scope.
export const GET = platformSplitRoute(async ({ params, scoped }) => {
  // By id, or by slug: the drawer is named by slug in the URL.
  const key = params.id ?? "";
  const tenant = await scoped(async () => (await listTenants()).find((t) => t.id === key || t.slug === key) ?? null);
  if (!tenant) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const live = !tenant.deletedAt && tenant.status === "ACTIVE";
  const health = live ? await tenantHealth(tenant.slug).catch(() => null) : null;
  const s = await scoped(() => tenantSummary(tenant.id, health));
  if (!s) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json(s, { headers: { "cache-control": "no-store" } });
});
