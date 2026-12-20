import { deploymentMode } from "@/lib/deployment-mode";
import { LIMIT_KEYS, type Plan, type TenantLimits } from "@/lib/platform/tenant-shape";

/**
 * Tells Captivo ID that a workspace's Access plan changed
 * (`PUT ${CAPTIVO_ID_ISSUER}/api/entitlement`, the same call Captivo Portal
 * makes in centerReportPlan).
 *
 * WHY. Captivo ID learns what an organisation is entitled to at registration
 * and from these reports only. Its answer is what the other products (and the
 * person's Captivo account) show, so a plan changed here in the platform
 * console and never reported would leave them showing the old tier.
 *
 * PUT REPLACES the entitlement, so the whole of it is sent: the tier, the caps
 * (the workspace's `limits`; null where it has none, which Access reads as
 * unlimited) and the expiry (always null: Access has no expiring plan).
 *
 * NEVER IN THE WAY. The local change is the one Access enforces, so it is
 * made first and this runs after it: fire-and-forget with a short timeout, a
 * failure is logged and the next change sends the whole entitlement again.
 * Only on the hosted service with Captivo ID configured, and only for a
 * workspace that belongs to a Captivo ID organisation (`captivoOrgId`; null on
 * a tenant an operator created by hand).
 */

const TIMEOUT_MS = 5_000;

export interface PlanReport {
  organizationId: string;
  plan: Plan;
  limits: TenantLimits;
}

/** Whether plan reports go out at all: the hosted service with Captivo ID's address and service secret. */
export function planReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return deploymentMode(env) === "saas" && !!env.CAPTIVO_ID_ISSUER?.trim() && !!env.CAPTIVO_ID_SERVICE_SECRET?.trim();
}

/** The request body Captivo ID's entitlement endpoint expects. Pure. */
export function entitlementBody(r: PlanReport): { organizationId: string; product: "ACCESS"; plan: Plan; limits: Record<string, number> | null; expiresAt: null } {
  const limits: Record<string, number> = {};
  for (const k of LIMIT_KEYS) {
    const v = r.limits[k];
    if (typeof v === "number" && Number.isInteger(v) && v > 0) limits[k] = v;
  }
  return {
    organizationId: r.organizationId,
    product: "ACCESS",
    plan: r.plan,
    limits: Object.keys(limits).length ? limits : null,
    expiresAt: null,
  };
}

/**
 * Sends the report and resolves to whether Captivo ID accepted it. Never
 * throws and never rejects; false also when nothing was sent (self-hosted,
 * not configured, no organisation).
 */
export async function reportPlanToCaptivoId(
  r: { organizationId: string | null } & Omit<PlanReport, "organizationId">,
  deps: { fetch?: typeof fetch; env?: Record<string, string | undefined>; log?: (msg: string) => void } = {},
): Promise<boolean> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((m: string) => console.warn(m));
  if (!planReportsEnabled(env) || !r.organizationId) return false;
  const issuer = env.CAPTIVO_ID_ISSUER!.trim().replace(/\/+$/, "");
  const secret = env.CAPTIVO_ID_SERVICE_SECRET!.trim();
  const f = deps.fetch ?? fetch;
  try {
    const res = await f(`${issuer}/api/entitlement`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Captivo-Service": secret },
      body: JSON.stringify(entitlementBody({ ...r, organizationId: r.organizationId })),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      log(`plan report to Captivo ID failed: HTTP ${res.status} (organisation ${r.organizationId}, plan ${r.plan}); sent again with the next change`);
      return false;
    }
    return true;
  } catch (e) {
    log(`plan report to Captivo ID failed: ${e instanceof Error ? e.message : String(e)} (organisation ${r.organizationId}, plan ${r.plan}); sent again with the next change`);
    return false;
  }
}
