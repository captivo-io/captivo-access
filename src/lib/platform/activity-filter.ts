// The platform Activity page's filters (kept in the URL so a view can be shared)
// and its row shape. Pure and free of server imports: the page's client code uses
// it too. The reads are in activity.ts.

export type ActivityKind = "admin" | "access";
export const ROW_OPTIONS = [50, 100, 250] as const;
export type RowOption = (typeof ROW_OPTIONS)[number];
/** The CSV may hold more than the page shows, never an unbounded read. */
export const CSV_MAX_ROWS = 5000;
export const SEARCH_MAX = 120;

export interface ActivityFilter { kind: ActivityKind; tenant: string | null; q: string; rows: RowOption }

/** Anything unknown falls back to the default rather than erroring: a hand-edited URL still opens. */
export function parseActivityFilter(sp: URLSearchParams | Record<string, string | string[] | undefined>): ActivityFilter {
  const get = (k: string): string => {
    if (sp instanceof URLSearchParams) return sp.get(k) ?? "";
    const v = sp[k];
    return (Array.isArray(v) ? v[0] : v) ?? "";
  };
  const kind: ActivityKind = get("kind") === "access" ? "access" : "admin";
  const t = get("tenant").trim();
  const tenant = t && t !== "all" && /^[A-Za-z0-9_-]{1,64}$/.test(t) ? t : null;
  const q = get("q").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, SEARCH_MAX);
  const n = Number(get("rows"));
  const rows = (ROW_OPTIONS as readonly number[]).includes(n) ? (n as RowOption) : 50;
  return { kind, tenant, q, rows };
}

/** The query string for a filter, defaults left out so the URL stays short. */
export function activityQuery(f: ActivityFilter): string {
  const p = new URLSearchParams();
  if (f.kind !== "admin") p.set("kind", f.kind);
  if (f.tenant) p.set("tenant", f.tenant);
  if (f.q) p.set("q", f.q);
  if (f.rows !== 50) p.set("rows", String(f.rows));
  const s = p.toString();
  return s ? `?${s}` : "";
}

export interface ActivityRow {
  id: string;
  at: string;
  tenantId: string;
  tenantName: string;
  slug: string;
  platform: boolean;
  actor: string;
  /** Admin: the action code. Access: ALLOW / DENY. */
  code: string;
  summary: string;
}


