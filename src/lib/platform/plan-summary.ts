import { isPlan, LIMIT_KEYS, PLAN_NAMES, type LimitKey, type Plan, type TenantLimits } from "@/lib/platform/tenant-shape";

/**
 * The plan badge in the sidebar and the "Your plan" page (/admin/plan): the
 * pure rules, shared with Captivo Portal and Captivo ID so the three products
 * say the same thing the same way.
 *
 * The plan is a LABEL here; the caps are the workspace's `limits`
 * (tenant-shape.ts). So a row exists for every key the workspace is capped
 * on, whatever the plan is called, and "unlimited" is said only where no cap
 * is set. Self-hosted (multi-tenancy off) has no plan at all: the loaders in
 * plan-summary-data.ts answer null before reading anything.
 */

/** Re-exported from tenant-shape.ts, the one copy of the plan names. */
export { PLAN_NAMES };

/** Counted allowances, in the order the page lists them. Retention is not a count. */
export const COUNTED_KEYS = ["maxConnectors", "maxSites", "maxUsers", "maxDirectories"] as const satisfies readonly LimitKey[];
export type CountedKey = (typeof COUNTED_KEYS)[number];

export const ROW_LABELS: Record<CountedKey, string> = {
  maxConnectors: "Connectors",
  maxSites: "Resources",
  maxUsers: "Users",
  maxDirectories: "Directories (LDAP/AD)",
};

export interface UsageRow {
  key: CountedKey;
  label: string;
  used: number;
  max: number;
}

/** "ok" under 80%, "near" from 80%, "full" at the cap, "over" past it. */
export type RowLevel = "ok" | "near" | "full" | "over";

export function rowLevel(used: number, max: number): RowLevel {
  if (max <= 0) return "ok";
  if (used > max) return "over";
  if (used === max) return "full";
  return used / max >= 0.8 ? "near" : "ok";
}

/** The badge's dot: amber from 80%, red at or over a cap; the worst row wins. */
export type BadgeDot = "warn" | "limit" | null;

export function badgeDot(rows: readonly Pick<UsageRow, "used" | "max">[]): BadgeDot {
  let dot: BadgeDot = null;
  for (const r of rows) {
    const l = rowLevel(r.used, r.max);
    if (l === "full" || l === "over") return "limit";
    if (l === "near") dot = "warn";
  }
  return dot;
}

/** The badge's accessible name (also its tooltip). */
export function badgeLabel(plan: Plan, dot: BadgeDot): string {
  const base = `Your plan: ${PLAN_NAMES[plan]}`;
  if (dot === "limit") return `${base} — a limit is reached`;
  if (dot === "warn") return `${base} — usage near a limit`;
  return base;
}

export const LEVEL_TEXT: Record<RowLevel, string | null> = {
  ok: null,
  near: "Near the limit",
  full: "Limit reached",
  over: "Over the limit",
};

/** Bar width in percent, capped at 100. */
export function barPercent(used: number, max: number): number {
  if (max <= 0) return 0;
  return Math.min(100, Math.round((used / max) * 100));
}

/** The workspace's counted caps as rows, in COUNTED_KEYS order; counts come from the caller. */
export function usageRows(limits: TenantLimits, counts: Partial<Record<CountedKey, number>>): UsageRow[] {
  const rows: UsageRow[] = [];
  for (const key of COUNTED_KEYS) {
    const max = limits[key];
    if (max === undefined) continue;
    rows.push({ key, label: ROW_LABELS[key], used: counts[key] ?? 0, max });
  }
  return rows;
}

/** The keys a workspace is capped on, for asking only the counts that matter. */
export function cappedKeys(limits: TenantLimits): CountedKey[] {
  return COUNTED_KEYS.filter((k) => limits[k] !== undefined);
}

/** A stored plan for display; an unknown value hides the badge (better nothing than the wrong tier). */
export function displayPlan(stored: unknown): Plan | null {
  return isPlan(stored) ? stored : null;
}

/** "Contact us": the same address and subject shape as Captivo ID's proMailto. */
export function contactMailto(workspaceName: string): string {
  return `mailto:support@captivo.io?subject=${encodeURIComponent(`Captivo Access Pro — ${workspaceName}`)}`;
}

/** "Plans and limits": the Access free-tier section of the Cloud guide on captivo.io. */
export const PLAN_DOCS_URL = "https://captivo.io/en/docs/access-cloud#section-2";

/** Where the badge and "See your plan" lead. */
export const PLAN_PAGE = "/admin/plan";

// Kept in step with LIMIT_KEYS: every limit is either counted or retention.
export const NON_COUNTED_KEYS = LIMIT_KEYS.filter((k) => !(COUNTED_KEYS as readonly string[]).includes(k));
