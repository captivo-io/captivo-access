// The platform Activity page: its filters (kept in the URL so a view can be
// shared), the query behind the page, the live feed and the CSV. The parsing and
// the CSV are pure and tested; the reads go through the platform functions.
import { adminEvents, accessEvents, type PlatformAdminEvent, type PlatformAccessEvent } from "@/lib/platform/sql";
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";

import type { ActivityFilter, ActivityKind, ActivityRow } from "@/lib/platform/activity-filter";
import { CSV_MAX_ROWS } from "@/lib/platform/activity-filter";
export * from "@/lib/platform/activity-filter";

export function adminRow(e: PlatformAdminEvent): ActivityRow {
  const platform = e.tenantId === PLATFORM_TENANT_ID;
  return { id: e.id, at: new Date(e.timestamp).toISOString(), tenantId: e.tenantId, tenantName: platform ? "Platform" : e.tenantName, slug: e.slug, platform, actor: e.actorEmail ?? "system", code: e.action, summary: e.summary };
}

export function accessRow(e: PlatformAccessEvent): ActivityRow {
  return {
    id: e.id, at: new Date(e.timestamp).toISOString(), tenantId: e.tenantId, tenantName: e.tenantName, slug: e.slug, platform: false,
    actor: `${e.userEmail ?? "—"} → ${e.siteName ?? e.host}`, code: e.decision, summary: e.reason ?? "",
  };
}

export async function queryActivity(f: ActivityFilter, limit: number = f.rows): Promise<ActivityRow[]> {
  const n = Math.max(1, Math.min(limit, CSV_MAX_ROWS));
  return f.kind === "admin" ? (await adminEvents(n, f.tenant, f.q || null)).map(adminRow) : (await accessEvents(n, f.tenant, f.q || null)).map(accessRow);
}

/**
 * The view as CSV. Every cell goes through `esc`, the console's formula-injection
 * guard (lib/audit/query.ts csvEscape): a summary or an e-mail address that
 * starts with = + - @ or a tab opens as text in a spreadsheet, not as a formula.
 */
export function activityCsv(kind: ActivityKind, rows: ActivityRow[], esc: (v: string) => string): string {
  const head = kind === "admin" ? ["time", "tenant", "slug", "actor", "action", "summary"] : ["time", "tenant", "slug", "user and resource", "decision", "reason"];
  const lines = [head.join(",")];
  for (const r of rows) lines.push([r.at, r.tenantName, r.slug, r.actor, r.code, r.summary].map((v) => esc(v)).join(","));
  return lines.join("\r\n") + "\r\n";
}
