import { NextResponse } from "next/server";
import { tenantRoute } from "@/lib/platform/route";
import { announcePlanChange, updateTenant } from "@/lib/platform/tenants";
import { recordPlatformAction } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

// Edit a tenant's name, plan, trial end, limits, capabilities and internal notes.
// Every save tells Captivo ID the plan and caps afterwards, without waiting
// for it (lib/platform/plan-reports.ts): the PUT is idempotent, and a report
// that failed is retried by the plan-reports cron.
export const PATCH = tenantRoute(async ({ req, actor, tenant, ip }) => {
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const trialRaw = typeof b.trialEndsAt === "string" && b.trialEndsAt ? new Date(b.trialEndsAt) : null;
  const plan = typeof b.plan === "string" ? b.plan : tenant.plan;
  await updateTenant(tenant.id, {
    name: typeof b.name === "string" ? b.name : tenant.name,
    plan,
    trialEndsAt: trialRaw,
    limits: b.limits,
    capabilities: b.capabilities,
    notes: typeof b.notes === "string" ? b.notes : tenant.notes,
  });
  // updateTenant has validated the plan (it throws otherwise); the plan and
  // caps are read back as stored and sent.
  announcePlanChange(tenant.id);
  await recordPlatformAction({
    actor, action: "platform.tenant.update", tenant, clientIp: ip,
    summary: `Updated tenant ${tenant.slug} (plan ${typeof b.plan === "string" ? b.plan : tenant.plan})`,
    metadata: { plan: b.plan ?? null, limits: b.limits ?? null, capabilities: b.capabilities ?? null, trialEndsAt: trialRaw?.toISOString() ?? null },
  });
  return NextResponse.json({ ok: true });
});
