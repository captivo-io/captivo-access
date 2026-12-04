"use client";

import { useEffect, useId, useRef, useState } from "react";
import { CardHead, PfIcon, Tag } from "../../_shell/ui";
import { errorText, pfFetch, usePlatform } from "../../_shell/client";

type Row = { tenantId: string; slug: string; tenantName: string; id: string; email: string; name: string; role: string; status: string; createdAt: string };

const ROLE_TONE: Record<string, "violet" | "blue" | "muted" | "warn"> = { PLATFORM: "warn", ADMIN: "violet", OPERATOR: "blue", AUDITOR: "blue", STAFF: "muted", VENDOR: "muted" };

/**
 * Find a user (README §5.2): every tenant's directory by e-mail, from two
 * characters on, debounced. The server allows it to platform operators only and
 * rate-limits it.
 */
export function UserSearch() {
  const { openTenant } = usePlatform();
  const id = useId();
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) { setRows(null); setError(null); setBusy(false); return; }
    setBusy(true);
    const n = ++seq.current;
    const t = setTimeout(async () => {
      const r = await pfFetch<{ users: Row[] }>(`/api/platform/users?email=${encodeURIComponent(term)}`);
      if (n !== seq.current) return;
      setBusy(false);
      if (r.ok) { setRows(r.body.users); setError(null); } else { setRows(null); setError(errorText(r.body.error, r.status)); }
    }, 350);
    return () => clearTimeout(t);
  }, [q]);
  const status = q.trim().length < 2 ? "Type at least two characters." : busy ? "Searching…" : error ? error : rows && rows.length === 0 ? "No user with that address in any tenant." : rows ? `${rows.length}${rows.length === 100 ? "+" : ""} found` : "";
  return (
    <section className="pc-card" aria-labelledby={`${id}-h`}>
      <CardHead id={`${id}-h`} icon="users" tone="blue" title="Find a user" description="Search every tenant by e-mail: which organisation is this person in, and with what role?" />
      <div className="pc-card-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <label className="pc-search" style={{ maxWidth: 460 }}>
          <PfIcon name="search" />
          <span className="pc-sr">E-mail or part of it</span>
          <input type="search" placeholder="e-mail or part of it" value={q} onChange={(e) => setQ(e.target.value)} maxLength={254} aria-describedby={`${id}-s`} />
        </label>
        <span id={`${id}-s`} className={`pc-small ${error ? "" : "pc-muted"}`} style={error ? { color: "var(--bad)" } : undefined} role="status">{status}</span>
      </div>
      {rows && rows.length > 0 ? (
        <div className="pc-table" role="table" aria-label="Users found">
          {rows.map((r) => (
            <div key={`${r.tenantId}:${r.id}`} className="pc-tr" role="row">
              <div className="pc-td" role="cell" style={{ flex: "2 1 240px" }}>{r.email}<span className="pc-sub">{r.name !== r.email ? r.name : ""}</span></div>
              <div className="pc-td" role="cell" style={{ flex: "1 1 160px" }}>
                {r.tenantId === "platform" ? <span className="pc-muted">Platform</span> : <button type="button" className="pc-link" onClick={() => openTenant(r.slug)}>{r.tenantName}</button>}
              </div>
              <div className="pc-td" role="cell" style={{ flex: "0 0 auto", display: "flex", gap: 6 }}>
                <Tag tone={ROLE_TONE[r.role] ?? "muted"}>{r.role}</Tag>
                {r.status !== "ACTIVE" ? <Tag tone="muted">{r.status}</Tag> : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
