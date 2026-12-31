import { NextResponse } from "next/server";
import { CONFIRM_REQUIRED, confirmed, jsonBody, tenantRoute } from "@/lib/platform/route";
import { setTenantStatus } from "@/lib/platform/tenants";
import { forceLogoutTenant } from "@/lib/platform/tenant-admin";
import { recordPlatformAction } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

// Suspend (ends every session) or re-activate a tenant. Suspending must be
// confirmed: the body says `confirm: true` (the console asks first).
export const POST = tenantRoute(async ({ req, actor, tenant, ip }) => {
  const body = await jsonBody(req);
  const status = body.status === "SUSPENDED" ? "SUSPENDED" : body.status === "ACTIVE" ? "ACTIVE" : null;
  if (!status) return NextResponse.json({ error: "invalid_status" }, { status: 400 });
  if (tenant.deletedAt) return NextResponse.json({ error: "tenant_deleted" }, { status: 409 });
  if (status === "SUSPENDED" && !confirmed(body)) return CONFIRM_REQUIRED();
  await setTenantStatus(tenant.id, status);
  let sessions = 0;
  if (status === "SUSPENDED") sessions = await forceLogoutTenant(tenant.id).catch((e) => {
    // The workspace is refused everywhere from here on; what is open ends at the data plane's minute check.
    console.error(`[tenants] ending the sessions of ${tenant.slug} failed:`, e);
    return 0;
  });
  await recordPlatformAction({ actor, action: status === "SUSPENDED" ? "platform.tenant.suspend" : "platform.tenant.activate", tenant, clientIp: ip, summary: `${status === "SUSPENDED" ? "Suspended" : "Activated"} tenant ${tenant.slug}${sessions ? ` (${sessions} sessions ended)` : ""}`, metadata: { reason: typeof body.reason === "string" ? body.reason.slice(0, 300) : undefined } });
  return NextResponse.json({ ok: true, status, sessions });
});
