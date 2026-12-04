import type { Role } from "@/generated/prisma/enums";
import { can } from "@/lib/auth/roles";
import { db } from "@/lib/db";
import { currentTenantId } from "@/lib/tenant/context";
import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { capabilityAllowed, tenantEnvelope } from "@/lib/tenant/envelope";
import { CAPABILITY_KEYS, CAPABILITY_LABELS, type CapabilityKey, type Plan } from "@/lib/platform/tenant-shape";
import { badgeDot, cappedKeys, displayPlan, usageRows, type BadgeDot, type CountedKey, type UsageRow } from "@/lib/platform/plan-summary";

/**
 * What the plan badge and /admin/plan read (rules in plan-summary.ts).
 *
 * USAGE IS FOR ADMINS ONLY. Everyone in the workspace sees the plan's name;
 * the counts, the dot and the bars are computed only for a role that can
 * configure the workspace (Admin) -- the server never asks for them
 * otherwise, so nothing about usage reaches an operator, auditor, staff or
 * vendor page.
 *
 * Self-hosted (multi-tenancy off) answers null before any lookup: there is no
 * plan, and the self-host package ships with every capability on.
 */

/** Usage is shown to the role that manages the workspace. */
export function seesUsage(role: Role): boolean {
  return can(role, "configure");
}

/** Counted the same way each gate counts (api/admin/connectors, sites, invites, directories). */
async function countOf(key: CountedKey): Promise<number> {
  switch (key) {
    case "maxConnectors": return db.connector.count({ where: { status: { not: "REVOKED" } } });
    case "maxSites": return db.site.count();
    case "maxUsers": return db.user.count();
    case "maxDirectories": return db.directory.count();
  }
}

async function storedPlan(): Promise<{ plan: Plan | null; name: string }> {
  try {
    const t = await db.tenant.findUnique({ where: { id: currentTenantId() }, select: { plan: true, name: true } });
    return { plan: displayPlan(t?.plan), name: t?.name ?? "" };
  } catch {
    return { plan: null, name: "" };
  }
}

async function rowsNow(): Promise<{ rows: UsageRow[]; retentionDays: number | null }> {
  const { limits } = await tenantEnvelope();
  const keys = cappedKeys(limits);
  const counts = await Promise.all(keys.map((k) => countOf(k).catch(() => 0)));
  const rows = usageRows(limits, Object.fromEntries(keys.map((k, i) => [k, counts[i]])));
  return { rows, retentionDays: limits.maxRecordingRetentionDays ?? null };
}

export interface PlanBadgeData {
  plan: Plan;
  dot: BadgeDot;
}

/** The sidebar badge; null when there is nothing to show (self-hosted, unknown plan). */
export async function loadPlanBadge(role: Role): Promise<PlanBadgeData | null> {
  if (!multiTenantEnabled()) return null;
  const { plan } = await storedPlan();
  if (!plan) return null;
  if (!seesUsage(role)) return { plan, dot: null };
  try {
    const { rows } = await rowsNow();
    return { plan, dot: badgeDot(rows) };
  } catch {
    return { plan, dot: null };
  }
}

export interface PlanPageData {
  plan: Plan;
  workspaceName: string;
  /** Null for a role that does not see usage. */
  usage: { rows: UsageRow[]; retentionDays: number | null } | null;
  /** Capabilities on for this workspace, for "Included in your plan". */
  capabilities: string[];
}

/** /admin/plan; null when self-hosted or the plan is unknown (the page 404s). */
export async function loadPlanPage(role: Role): Promise<PlanPageData | null> {
  if (!multiTenantEnabled()) return null;
  const { plan, name } = await storedPlan();
  if (!plan) return null;
  const on = await Promise.all(CAPABILITY_KEYS.map((k) => capabilityAllowed(k).catch(() => false)));
  const capabilities = CAPABILITY_KEYS.filter((_, i) => on[i]).map((k: CapabilityKey) => CAPABILITY_LABELS[k]);
  const usage = seesUsage(role) ? await rowsNow() : null;
  return { plan, workspaceName: name, usage, capabilities };
}
