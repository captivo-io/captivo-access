import { base } from "@/lib/db";
import { isPlan, parseLimits } from "@/lib/platform/tenant-shape";
import { planReportsEnabled, putPlanToCaptivoId, type PlanReportResult } from "@/lib/platform/report-plan";

/**
 * Keeps Captivo ID's copy of each linked workspace's Access plan correct.
 *
 * WHY A RECONCILE AND NOT ONLY A REPORT ON CHANGE. Access used to tell Captivo
 * ID about a plan once, fire-and-forget, when an operator changed it. A
 * workspace whose plan was set before reports existed, or whose one report
 * failed, kept a stale plan in Captivo ID for good. Captivo Trust had the same
 * gap (its ADR-225); this mirrors its fix.
 *
 * HOW. State lives on the Tenant row (planReport* columns). A database trigger
 * (prisma/rls/bootstrap.sql §9) queues the report and raises its generation
 * whenever plan, limits or captivoOrgId change on a linked workspace -- which
 * includes creation with an organisation, i.e. the link. A send reads plan,
 * limits and generation in one row and records success only for that
 * generation, so a slow send that lands after a newer one leaves the row
 * queued again instead of claiming it.
 *
 * The plan-reports cron (hosted service only, hourly) sends every linked,
 * live workspace whose report was never queued, is queued or failed and due,
 * or was last sent more than 24 hours ago. Failures back off 5 minutes
 * doubling, capped at a day, and are never given up.
 *
 * IDEMPOTENT. Captivo ID's PUT /api/entitlement replaces the entitlement, so a
 * repeated report changes nothing; extra passes are harmless.
 *
 * NOT INSIDE A TENANT SCOPE. A tenant scope is a database transaction with a
 * 5-second budget; an HTTP call to Captivo ID must not hold one open. The
 * SECURITY DEFINER functions are called on the plain client instead.
 */

/** Workspaces handled per cron pass, at most. */
export const DEFAULT_BATCH = 200;
/** A pass stops starting new sends after this long. */
export const DEFAULT_BUDGET_MS = 8 * 60_000;

interface DueRow {
  id: string;
  captivoOrgId: string;
  plan: string;
  limits: unknown;
  generation: number;
  attempts: number;
}

export type SendOutcome = "sent" | "failed" | "skipped";

interface Deps {
  put?: (r: Parameters<typeof putPlanToCaptivoId>[0]) => Promise<PlanReportResult>;
  enabled?: () => boolean;
}

async function due(limit: number, id: string | null): Promise<DueRow[]> {
  return base.$queryRawUnsafe<DueRow[]>(`SELECT * FROM platform_plan_report_due($1::int, $2)`, limit, id);
}

async function sendRow(row: DueRow, deps: Deps): Promise<SendOutcome> {
  const put = deps.put ?? putPlanToCaptivoId;
  const result = await put({
    organizationId: row.captivoOrgId,
    plan: isPlan(row.plan) ? row.plan : "free",
    limits: parseLimits(row.limits),
  });
  const generation = Number(row.generation);
  // Both functions are run with $executeRawUnsafe: Prisma 7 cannot deserialize
  // a void result column, and the boolean of _sent is not needed here.
  if (result.ok) {
    await base.$executeRawUnsafe(`SELECT platform_plan_report_sent($1, $2::int)`, row.id, generation);
    return "sent";
  }
  // "disabled" only happens when reports were switched off mid-pass; nothing was sent.
  if (result.error === "disabled") return "skipped";
  await base.$executeRawUnsafe(`SELECT platform_plan_report_failed($1, $2::int, $3)`, row.id, generation, result.error);
  console.warn(`plan report to Captivo ID: workspace ${row.id} failed (${result.error}), attempt ${Number(row.attempts) + 1}`);
  return "failed";
}

/**
 * Send one workspace's current plan now. "skipped" when reports are off or
 * the workspace is not linked (or is soft-deleted). Throws only on a database
 * error.
 */
export async function sendPlanReportNow(id: string, deps: Deps = {}): Promise<SendOutcome> {
  if (!(deps.enabled ?? planReportsEnabled)()) return "skipped";
  const [row] = await due(1, id);
  if (!row) return "skipped";
  return sendRow(row, deps);
}

/**
 * After a plan or cap change, or the link: send without the caller waiting and
 * without ever failing it. The trigger has already queued the report, so a
 * send that does not land is picked up by the cron.
 */
export function announcePlanReport(id: string): void {
  if (!planReportsEnabled()) return;
  void sendPlanReportNow(id).catch((e: unknown) => {
    console.warn(`plan report to Captivo ID failed: ${e instanceof Error ? e.message : String(e)} (workspace ${id}); retried by the plan-reports cron`);
  });
}

export interface ReconcileResult {
  skipped: boolean;
  candidates: number;
  sent: number;
  failed: number;
  /** Left for the next pass because the time budget ran out. */
  deferred: number;
}

/** One cron pass. Logs one line of counts. */
export async function reconcilePlanReports(
  opts: { limit?: number; budgetMs?: number; clock?: () => number } & Deps = {},
): Promise<ReconcileResult> {
  if (!(opts.enabled ?? planReportsEnabled)()) return { skipped: true, candidates: 0, sent: 0, failed: 0, deferred: 0 };
  const clock = opts.clock ?? Date.now;
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const rows = await due(opts.limit ?? DEFAULT_BATCH, null);
  const started = clock();
  let sent = 0;
  let failed = 0;
  let handled = 0;
  for (const row of rows) {
    if (clock() - started > budgetMs) break;
    const outcome = await sendRow(row, opts);
    handled++;
    if (outcome === "sent") sent++;
    else if (outcome === "failed") failed++;
  }
  const result = { skipped: false, candidates: rows.length, sent, failed, deferred: rows.length - handled };
  console.log(`plan reports to Captivo ID reconciled: candidates=${result.candidates} sent=${sent} failed=${failed} deferred=${result.deferred}`);
  return result;
}
