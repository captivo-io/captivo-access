"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTimezone } from "@/app/(app)/_shell/timezone-context";
import { timeAgo } from "@/lib/format";
import { Empty, HealthPair, Monogram, PfIcon, PLAN_TONE, StatusTag, Tag, Td } from "../../_shell/ui";
import { displayDate, usePlatform } from "../../_shell/client";
import { planName } from "@/lib/platform/tenant-shape";

export interface TenantRowJSON {
  id: string; slug: string; name: string; status: string; plan: string; deletedAt: string | null; createdAt: string;
  users: number; admins: number; sites: number; connectors: number; connectorsOnline: number; requestsPending: number; lastActivity: string | null;
  dns: string | null; cert: string | null; cronStale: boolean; problems: string[];
}

export const FILTERS = ["all", "active", "suspended", "problems", "deleted"] as const;
export type Filter = (typeof FILTERS)[number];
const LABEL: Record<Filter, string> = { all: "All", active: "Active", suspended: "Suspended", problems: "Problems", deleted: "Deleted" };
export const PAGE_SIZE = 25;

/** Rows for a status filter and a name/slug search. "All" leaves deleted tenants out. Pure. */
export function filterTenants(rows: TenantRowJSON[], filter: Filter, q: string): TenantRowJSON[] {
  const needle = q.trim().toLowerCase();
  return rows.filter((r) => {
    if (filter === "deleted") { if (!r.deletedAt) return false; }
    else if (r.deletedAt) return false;
    if (filter === "active" && r.status !== "ACTIVE") return false;
    if (filter === "suspended" && r.status !== "SUSPENDED") return false;
    if (filter === "problems" && r.problems.length === 0) return false;
    if (needle && !(r.name.toLowerCase().includes(needle) || r.slug.includes(needle))) return false;
    return true;
  });
}

const COLS = { tenant: { flex: "2 1 200px" }, plan: { flex: "0 0 96px" }, status: { flex: "0 0 104px" }, users: { flex: "0 0 80px" }, res: { flex: "0 0 84px" }, conn: { flex: "0 0 112px" }, health: { flex: "0 0 112px" }, last: { flex: "1 1 150px" }, open: { flex: "0 0 70px", display: "flex", justifyContent: "flex-end" } } satisfies Record<string, React.CSSProperties>;

export function TenantsTable({ rows, initial }: { rows: TenantRowJSON[]; initial: { status: string; q: string; page: number } }) {
  const tz = useTimezone();
  const { openTenant } = usePlatform();
  const [filter, setFilter] = useState<Filter>((FILTERS as readonly string[]).includes(initial.status) ? (initial.status as Filter) : "all");
  const [q, setQ] = useState(initial.q);
  const [page, setPage] = useState(Math.max(1, initial.page));
  const first = useRef(true);

  // The filters live in the URL (?status=&q=&page=) so a view can be shared.
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const t = setTimeout(() => {
      const p = new URLSearchParams(window.location.search);
      if (filter === "all") p.delete("status"); else p.set("status", filter);
      if (q.trim()) p.set("q", q.trim()); else p.delete("q");
      if (page > 1) p.set("page", String(page)); else p.delete("page");
      const qs = p.toString();
      window.history.replaceState(null, "", `/platform/tenants${qs ? `?${qs}` : ""}`);
    }, 250);
    return () => clearTimeout(t);
  }, [filter, q, page]);

  const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f, filterTenants(rows, f, "").length])) as Record<Filter, number>, [rows]);
  const shown = useMemo(() => filterTenants(rows, filter, q), [rows, filter, q]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const at = Math.min(page, pages);
  const slice = shown.slice((at - 1) * PAGE_SIZE, at * PAGE_SIZE);

  return (
    <>
      <div className="pc-toolbar">
        <div className="pc-toolbar" role="group" aria-label="Status">
          {FILTERS.map((f) => (
            <button key={f} type="button" className="pc-chip" aria-pressed={filter === f} onClick={() => { setFilter(f); setPage(1); }}>{LABEL[f]} <span>{counts[f]}</span></button>
          ))}
        </div>
        <span className="pc-grow" />
        <label className="pc-search" style={{ width: 280, maxWidth: "100%" }}>
          <PfIcon name="search" />
          <span className="pc-sr">Search tenants</span>
          <input type="search" placeholder="Search name or slug…" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
        </label>
      </div>
      <section className="pc-card" aria-label="Tenants">
        <div className="pc-table" role="table" aria-label="Tenants" aria-rowcount={shown.length}>
          <div className="pc-th" role="row">
            <span role="columnheader" style={COLS.tenant}>Tenant</span><span role="columnheader" style={COLS.plan}>Plan</span><span role="columnheader" style={COLS.status}>Status</span>
            <span role="columnheader" style={COLS.users}>Users</span><span role="columnheader" style={COLS.res}>Resources</span><span role="columnheader" style={COLS.conn}>Connectors</span>
            <span role="columnheader" style={COLS.health}>Health</span><span role="columnheader" style={COLS.last}>Last activity</span><span role="columnheader" style={COLS.open}><span className="pc-sr">Open</span></span>
          </div>
          {slice.length === 0 ? (
            <Empty title={rows.length === 0 ? "No tenants yet." : "No tenant matches."} text={rows.length === 0 ? "Create the first one with “New tenant”." : "Clear the search or pick another status."} />
          ) : slice.map((r, i) => (
            <div key={r.id} className={`pc-tr${r.deletedAt ? " dim" : ""}`} role="row" style={{ animationDelay: `${Math.min(i, 12) * 40}ms` }}>
              <Td style={COLS.tenant} className="wide">
                <div className="pc-who">
                  <Monogram name={r.name} />
                  <div>
                    <button type="button" className="pc-link" onClick={() => openTenant(r.slug)}>{r.name}</button>
                    <span className="pc-sub mono">{r.slug}</span>
                  </div>
                </div>
              </Td>
              <Td label="Plan" style={COLS.plan}><Tag tone={PLAN_TONE[r.plan] ?? "muted"}>{planName(r.plan)}</Tag></Td>
              <Td label="Status" style={COLS.status}><StatusTag status={r.status} deleted={!!r.deletedAt} /></Td>
              <Td label="Users" style={COLS.users}>{r.users}<span className="pc-sub">{r.admins} admin{r.admins === 1 ? "" : "s"}</span></Td>
              <Td label="Resources" style={COLS.res}>{r.sites}{r.requestsPending ? <span className="pc-sub">{r.requestsPending} pending</span> : null}</Td>
              <Td label="Connectors" style={COLS.conn}>{r.connectors === 0 ? <span className="pc-muted">—</span> : <Tag tone={r.connectorsOnline === r.connectors ? "ok" : r.connectorsOnline === 0 ? "bad" : "warn"}>{r.connectorsOnline}/{r.connectors} online</Tag>}</Td>
              <Td label="Health" style={COLS.health}>{r.deletedAt || r.status !== "ACTIVE" ? <span className="pc-muted">—</span> : <HealthPair dns={r.dns} cert={r.cert} />}{r.cronStale && !r.deletedAt ? <span className="pc-sub" style={{ color: "var(--warn)" }}>jobs stale</span> : null}</Td>
              <Td label="Last activity" style={COLS.last}>{r.lastActivity ? <span title={r.lastActivity}>{timeAgo(new Date(r.lastActivity))}</span> : <span className="pc-muted">never</span>}<span className="pc-sub mono">created {displayDate(r.createdAt, tz)}</span></Td>
              <Td style={COLS.open}><button type="button" className="pc-btn sm" onClick={() => openTenant(r.slug)} aria-label={`Open ${r.name}`}>Open</button></Td>
            </div>
          ))}
        </div>
        {shown.length > PAGE_SIZE ? (
          <div className="pc-pager">
            <span>{(at - 1) * PAGE_SIZE + 1}–{Math.min(at * PAGE_SIZE, shown.length)} of {shown.length}</span>
            <div>
              <button type="button" className="pc-btn sm" disabled={at <= 1} onClick={() => setPage(at - 1)}>Previous</button>
              <button type="button" className="pc-btn sm" disabled={at >= pages} onClick={() => setPage(at + 1)}>Next</button>
            </div>
          </div>
        ) : null}
      </section>
    </>
  );
}
