import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/secure-compare";
import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { withTenant } from "@/lib/tenant/scope";
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";
import { recordCronRun } from "@/lib/cron/heartbeat";
import { planReportsEnabled } from "@/lib/platform/report-plan";
import { reconcilePlanReports } from "@/lib/platform/plan-reports";

export const dynamic = "force-dynamic";

function cronAuthorized(req: NextRequest): boolean {
  const s = process.env.CRON_SECRET;
  return !!s && timingSafeEqualStr(req.headers.get("authorization"), `Bearer ${s}`);
}

// Hourly: re-sends each linked workspace's plan to Captivo ID when its last
// report is missing, failed or older than a day (lib/platform/plan-reports.ts).
// No-op on self-host (no platform tenant, no Captivo ID link) and wherever
// Captivo ID is not configured.
export async function POST(req: NextRequest) {
  if (!cronAuthorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!multiTenantEnabled()) return NextResponse.json({ ok: true, skipped: "single_tenant" });
  await withTenant(PLATFORM_TENANT_ID, () => recordCronRun("plan-reports"));
  if (!planReportsEnabled()) return NextResponse.json({ ok: true, skipped: "not_configured" });
  // Outside any tenant scope on purpose: the sends are HTTP calls, and a
  // tenant scope is a database transaction with a short budget.
  const result = await reconcilePlanReports();
  return NextResponse.json({ ok: true, ...result });
}
