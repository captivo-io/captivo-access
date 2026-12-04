import { notFound } from "next/navigation";
import { requireUser } from "@/lib/current-user";
import { withRequestTenant } from "@/lib/tenant/request";
import { loadPlanPage } from "@/lib/platform/plan-summary-data";
import { PlanView } from "./plan-view";

export const dynamic = "force-dynamic";
export const metadata = { title: "Your plan" };

/**
 * "Your plan": the page the sidebar's plan badge opens. Anyone in the workspace
 * may read it; usage (counts and bars) is computed and rendered only for an
 * Admin (plan-summary-data.ts seesUsage). Self-hosted has no plan: 404.
 */
async function PlanPageImpl() {
  const user = await requireUser();
  const data = await loadPlanPage(user.role);
  if (!data) notFound();
  return <PlanView data={data} />;
}

export default async function PlanPage(...args: Parameters<typeof PlanPageImpl>) {
  return withRequestTenant(() => PlanPageImpl(...args));
}
