"use client";
import { useEffect, useRef, useState } from "react";
import type { UsageReport, UsageServer } from "@/lib/vault/usage";
import { UseRow } from "./usage-row";

// The same question on every other Windows server, one request per server, so a
// slow one holds nobody up and what is found shows at once.

const AT_ONCE = 3;
type Result = { server: UsageServer; report?: UsageReport; error?: string };

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function OtherServers({ siteId, username }: { siteId: string; username: string }) {
  const [servers, setServers] = useState<UsageServer[] | null>(null);
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const stop = useRef<AbortController | null>(null);
  useEffect(() => () => stop.current?.abort(), []);

  async function look() {
    const ctl = new AbortController();
    stop.current = ctl;
    setBusy(true); setErr(null); setServers(null); setResults([]);
    const url = `/api/admin/sites/${siteId}/usage`;
    try {
      const res = await fetch(url, { signal: ctl.signal });
      const j = (await res.json().catch(() => null)) as { servers?: UsageServer[]; detail?: string } | null;
      if (!res.ok || !j?.servers) throw new Error(j?.detail ?? "Something went wrong. Try again.");
      setServers(j.servers);
      const queue = j.servers.filter((s) => !s.why);
      const worker = async () => {
        for (let server = queue.shift(); server && !ctl.signal.aborted; server = queue.shift()) {
          let r: Result;
          try {
            const a = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ server: server.siteId }), signal: ctl.signal });
            const b = (await a.json().catch(() => null)) as (UsageReport & { detail?: string }) | null;
            r = a.ok && b ? { server, report: b } : { server, error: b?.detail ?? "could not be read" };
          } catch {
            if (ctl.signal.aborted) return;
            r = { server, error: "the request did not get through" };
          }
          setResults((x) => [...x, r]);
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, worker));
    } catch (e) {
      if (!ctl.signal.aborted) setErr(e instanceof Error ? e.message : "Something went wrong.");
    } finally { setBusy(false); }
  }

  const ready = servers?.filter((s) => !s.why) ?? [];
  const skipped = servers?.filter((s) => s.why) ?? [];
  const found = results.filter((r) => r.report?.uses.length);
  const gaps = results.filter((r) => r.error || r.report?.unread.length);
  const clean = results.length - results.filter((r) => r.error || r.report?.unread.length || r.report?.uses.length).length;
  const missed = ready.length - results.length;

  return (
    <div className="usage-others">
      <div className="rot-head">
        <div>
          <h3>On your other servers</h3>
          <p className="cell-sub">{username} is a domain account: a service on any server of the domain can use it. This looks on every other Windows server that has a remote desktop resource with a saved account, each through its own administrator account. Keep this page open meanwhile.</p>
        </div>
        {busy
          ? <button type="button" className="btn" onClick={() => stop.current?.abort()}>Stop</button>
          : <button type="button" className="btn" onClick={() => void look()}>{servers ? "Look again" : "Look on other servers"}</button>}
      </div>
      {err && <p className="rf-msg bad" role="status">{err}</p>}
      {servers && (
        <>
          <p className="rf-hint" role="status">
            {servers.length === 0 ? "No other Windows server has a remote desktop resource with a saved account."
              : ready.length === 0 ? "None of your other servers can be read yet."
              : busy ? `Looked on ${results.length} of ${count(ready.length, "server", "servers")}…`
              : `Looked on ${results.length} of ${count(ready.length, "server", "servers")}.${missed > 0 ? " Stopped before the rest." : ""}`}
          </p>
          {found.map((r) => (
            <div key={r.server.siteId}>
              <p className="cell-sub"><b>{r.server.name}</b> · <span className="mono">{r.server.host}</span></p>
              <ul className="usage-list" aria-label={`Uses of ${username} on ${r.server.name}`}>{r.report!.uses.map((u, i) => <UseRow key={i} u={u} />)}</ul>
            </div>
          ))}
          {clean > 0 && <p className="rf-msg ok">{count(clean, "server does", "servers do")} not use {username} in any service, scheduled task or IIS setting.</p>}
          {gaps.length > 0 && (
            <div className="rf-msg warn">
              <p>Not fully read:</p>
              {gaps.map((r) => <p key={r.server.siteId}><b>{r.server.name}</b>: {r.error ?? r.report!.unread.join("; ")}</p>)}
            </div>
          )}
          {skipped.length > 0 && (
            <details>
              <summary>{count(skipped.length, "server was", "servers were")} not looked at</summary>
              <ul className="usage-list">{skipped.map((s) => <li key={s.siteId} className="rf-row"><span className="rf-row-t"><b>{s.name}</b><span className="cell-sub"><span className="mono">{s.host}</span> · {s.why}</span></span></li>)}</ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}
