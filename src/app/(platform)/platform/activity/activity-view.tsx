"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { activityQuery, ROW_OPTIONS, type ActivityFilter, type ActivityRow } from "@/lib/platform/activity-filter";
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";
import { useTimezone } from "@/app/(app)/_shell/timezone-context";
import { CardHead, Empty, PfIcon, Tag, Td } from "../../_shell/ui";
import { dayClock, errorText, pfFetch, usePlatform } from "../../_shell/client";

const POLL_MS = 30_000;

// The CSV link follows the page's own query string, which ActivityView keeps current.
const URL_EVENT = "pf:activity-filter";
function subscribeUrl(cb: () => void) {
  window.addEventListener("popstate", cb);
  window.addEventListener(URL_EVENT, cb);
  return () => { window.removeEventListener("popstate", cb); window.removeEventListener(URL_EVENT, cb); };
}
function filterSearch(): string {
  const p = new URLSearchParams(window.location.search);
  p.delete("drawer");
  const s = p.toString();
  return s ? `?${s}` : "";
}
export function CsvButton() {
  const search = useSyncExternalStore(subscribeUrl, filterSearch, () => "");
  return (
    <a className="pc-btn" href={`/api/platform/activity/export${search}`} download>
      Download CSV <PfIcon name="download" size={15} />
    </a>
  );
}

const COLS = { when: { flex: "0 0 128px" }, tenant: { flex: "0 0 150px" }, actor: { flex: "1 1 200px" }, code: { flex: "0 1 210px" }, summary: { flex: "2 1 260px" } } satisfies Record<string, React.CSSProperties>;

/**
 * Activity (README §5.5): the filters apply as they change and live in the URL
 * (?kind=&tenant=&q=&rows=); every change is a server query with a bounded row
 * count. The list refreshes itself every 30 seconds while the tab is visible.
 */
export function ActivityView({ initialFilter, initialRows, tenants }: { initialFilter: ActivityFilter; initialRows: ActivityRow[]; tenants: { id: string; name: string; slug: string; deleted: boolean }[] }) {
  const { openTenant } = usePlatform();
  const tz = useTimezone();
  const [f, setF] = useState<ActivityFilter>(initialFilter);
  const [qInput, setQInput] = useState(initialFilter.q);
  const [rows, setRows] = useState(initialRows);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const first = useRef(true);

  // The search box is debounced into the filter.
  useEffect(() => {
    const t = setTimeout(() => setF((p) => (p.q === qInput.trim() ? p : { ...p, q: qInput.trim().slice(0, 120) })), 300);
    return () => clearTimeout(t);
  }, [qInput]);

  async function load(filter: ActivityFilter, quiet = false) {
    const n = ++seq.current;
    if (!quiet) setLoading(true);
    const r = await pfFetch<{ rows: ActivityRow[] }>(`/api/platform/activity${activityQuery(filter)}`);
    if (n !== seq.current) return;
    setLoading(false);
    if (r.ok) { setRows(r.body.rows); setError(null); } else if (!quiet) setError(errorText(r.body.error, r.status));
  }

  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const p = new URLSearchParams(activityQuery(f));
    const drawer = new URLSearchParams(window.location.search).get("drawer");
    if (drawer) p.set("drawer", drawer);
    const qs = p.toString();
    window.history.replaceState(null, "", `/platform/activity${qs ? `?${qs}` : ""}`);
    window.dispatchEvent(new Event(URL_EVENT));
    void load(f);
  }, [f]);

  useEffect(() => {
    const id = setInterval(() => { if (document.visibilityState === "visible") void load(f, true); }, POLL_MS);
    return () => clearInterval(id);
  }, [f]);

  const tenantName = f.tenant === PLATFORM_TENANT_ID ? "Platform" : tenants.find((t) => t.id === f.tenant)?.name;
  return (
    <>
      <div className="pc-toolbar">
        <div className="pc-seg" role="radiogroup" aria-label="Kind">
          {(["admin", "access"] as const).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={f.kind === k} className="pc-seg-opt" onClick={() => setF((p) => ({ ...p, kind: k }))}>{k === "admin" ? "Admin actions" : "Access decisions"}</button>
          ))}
        </div>
        <label className="pc-sr" htmlFor="pc-act-tenant">Tenant</label>
        <select id="pc-act-tenant" className="pc-select" value={f.tenant ?? "all"} onChange={(e) => setF((p) => ({ ...p, tenant: e.target.value === "all" ? null : e.target.value }))}>
          <option value="all">All tenants</option>
          <option value={PLATFORM_TENANT_ID}>Platform</option>
          {tenants.map((t) => <option key={t.id} value={t.id}>{t.name}{t.deleted ? " (deleted)" : ""}</option>)}
        </select>
        <label className="pc-search" style={{ flex: "1 1 260px", maxWidth: 420 }}>
          <PfIcon name="search" />
          <span className="pc-sr">Search actor, action or summary</span>
          <input type="search" placeholder="Search actor, action or summary…" value={qInput} maxLength={120} onChange={(e) => setQInput(e.target.value)} />
        </label>
        <span className="pc-grow" />
        <span className="pc-muted pc-small" id="pc-rows-l">Rows</span>
        <div className="pc-seg" role="radiogroup" aria-labelledby="pc-rows-l">
          {ROW_OPTIONS.map((n) => (
            <button key={n} type="button" role="radio" aria-checked={f.rows === n} className="pc-seg-opt" onClick={() => setF((p) => ({ ...p, rows: n }))}>{n}</button>
          ))}
        </div>
      </div>
      <section className="pc-card" aria-labelledby="pc-act-h" aria-busy={loading}>
        <CardHead id="pc-act-h" icon={f.kind === "admin" ? "activity" : "key"} tone={f.kind === "admin" ? "cyan" : "violet"} title={f.kind === "admin" ? "Admin actions" : "Access decisions"}
          description={`${rows.length} shown · newest first${tenantName ? ` · ${tenantName}` : ""}${f.q ? ` · matching “${f.q}”` : ""}`}
          right={<Tag tone="ok" live>LIVE</Tag>} />
        {error ? <div className="pc-error" role="alert">{error} <button type="button" className="pc-link" onClick={() => void load(f)}>Retry</button></div> : null}
        <div className="pc-table" role="table" aria-label={f.kind === "admin" ? "Admin actions" : "Access decisions"} style={{ opacity: loading ? 0.55 : 1, transition: "opacity .15s" }}>
          <div className="pc-th" role="row">
            <span role="columnheader" style={COLS.when}>When</span><span role="columnheader" style={COLS.tenant}>Tenant</span>
            <span role="columnheader" style={COLS.actor}>{f.kind === "admin" ? "Actor" : "User → resource"}</span>
            <span role="columnheader" style={COLS.code}>{f.kind === "admin" ? "Action" : "Decision"}</span>
            <span role="columnheader" style={COLS.summary}>{f.kind === "admin" ? "Summary" : "Reason"}</span>
          </div>
          {rows.length === 0 && !loading ? <Empty title="No events match these filters." text={f.q || f.tenant ? "Clear the search or pick all tenants." : "Nothing has been recorded yet."} /> : rows.map((r, i) => (
            <div key={r.id} className="pc-tr" role="row" style={{ animationDelay: `${Math.min(i, 12) * 40}ms` }}>
              <Td label="When" style={COLS.when}><span className="pc-mono pc-small" title={r.at}>{dayClock(r.at, tz)}</span></Td>
              <Td label="Tenant" style={COLS.tenant}>{r.platform ? <span className="pc-muted" style={{ fontWeight: 600 }}>Platform</span> : <button type="button" className="pc-link" onClick={() => openTenant(r.slug)}>{r.tenantName}</button>}</Td>
              <Td label={f.kind === "admin" ? "Actor" : "User → resource"} style={COLS.actor}><span style={{ overflowWrap: "anywhere" }}>{r.actor}</span></Td>
              <Td label={f.kind === "admin" ? "Action" : "Decision"} style={COLS.code}>{f.kind === "admin" ? <span className="pc-code" title={r.code}>{r.code}</span> : <Tag tone={r.code === "ALLOW" ? "ok" : "bad"}>{r.code}</Tag>}</Td>
              <Td label={f.kind === "admin" ? "Summary" : "Reason"} style={COLS.summary} className="wide"><span style={{ overflowWrap: "anywhere" }}>{r.summary || <span className="pc-muted">—</span>}</span></Td>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
