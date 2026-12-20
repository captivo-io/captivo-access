import { NextResponse } from "next/server";
import { jsonBody, tenantRoute } from "@/lib/platform/route";
import { announcePlanChange, updateTenant } from "@/lib/platform/tenants";
import { isPlan, PLANS } from "@/lib/platform/tenant-shape";
import { recordPlatformAction } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

// Move a tenant to another plan from the drawer. Everything else about the
// tenant (name, limits, capabilities, notes) is written back as it is. Captivo
// ID is told afterwards, without waiting for it; a failed report is retried by
// the plan-reports cron (lib/platform/plan-reports.ts).
export const POST = tenantRoute(async ({ req, actor, tenant, ip }) => {
  const b = await jsonBody(req);
  if (!isPlan(b.plan)) return NextResponse.json({ error: "invalid_plan", plans: PLANS }, { status: 400 });
  if (tenant.deletedAt) return NextResponse.json({ error: "tenant_deleted" }, { status: 409 });
  if (b.plan === tenant.plan) return NextResponse.json({ ok: true, plan: tenant.plan });
  await updateTenant(tenant.id, { name: tenant.name, plan: b.plan, trialEndsAt: null, limits: tenant.limits, capabilities: tenant.capabilities, notes: tenant.notes });
  announcePlanChange(tenant.id);
  await recordPlatformAction({ actor, action: "platform.tenant.plan", tenant, clientIp: ip, summary: `Moved tenant ${tenant.slug} from ${tenant.plan} to ${b.plan}`, metadata: { from: tenant.plan, to: b.plan } });
  return NextResponse.json({ ok: true, plan: b.plan });
});
