import { NextResponse } from "next/server";
import { tenantRoute } from "@/lib/platform/route";
import { announcePlanChange, updateTenant } from "@/lib/platform/tenants";
import { isPlan, parseLimits } from "@/lib/platform/tenant-shape";
import { recordPlatformAction } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

// Edit a tenant's name, plan, trial end, limits, capabilities and internal notes.
// Every save tells Captivo ID the plan and caps afterwards, without waiting
// for it (lib/platform/report-plan.ts): the PUT is idempotent, and saving
// again is how an operator resends a report that failed.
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
  // updateTenant has validated the plan (it throws otherwise); the caps are sent as stored.
  if (isPlan(plan)) announcePlanChange(tenant.id, plan, parseLimits(b.limits));
  await recordPlatformAction({
    actor, action: "platform.tenant.update", tenant, clientIp: ip,
    summary: `Updated tenant ${tenant.slug} (plan ${typeof b.plan === "string" ? b.plan : tenant.plan})`,
    metadata: { plan: b.plan ?? null, limits: b.limits ?? null, capabilities: b.capabilities ?? null, trialEndsAt: trialRaw?.toISOString() ?? null },
  });
  return NextResponse.json({ ok: true });
});
