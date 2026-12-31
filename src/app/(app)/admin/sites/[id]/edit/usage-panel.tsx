"use client";
import { useState } from "react";
import { byAccount, USAGE_MIN_CONNECTOR, USE_KIND_LABEL, type AccountUse, type UsageReport } from "@/lib/vault/usage";

// What on a Windows server signs in with a saved password (lib/vault/usage.ts):
// this resource's account first, then every other account found.

type Answer = UsageReport & { account: string; host: string };

function Row({ u }: { u: AccountUse }) {
  return (
    <li className="rf-row">
      <span className="rf-row-t">
        <b>{u.label || u.name}</b>
        <span className="cell-sub">{USE_KIND_LABEL[u.kind]}{u.label && u.label !== u.name ? <> · <span className="mono">{u.name}</span></> : ""}{u.state ? ` · ${u.state}` : ""}</span>
      </span>
    </li>
  );
}

export function UsagePanel({ siteId, host, username, ready, rotating }: { siteId: string; host: string; username: string; ready: boolean; rotating: boolean }) {
  const [report, setReport] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function look() {
    setBusy(true); setErr(null);
    try {
      const res = await fetch(`/api/admin/sites/${siteId}/usage`, { method: "POST" });
      const j = (await res.json().catch(() => null)) as (Answer & { detail?: string }) | null;
      if (!res.ok || !j) throw new Error(j?.detail ?? "Something went wrong. Try again.");
      setReport(j);
    } catch (e) {
      setReport(null);
      setErr(e instanceof Error ? e.message : "Something went wrong.");
    } finally { setBusy(false); }
  }

  const mine = report?.uses.filter((u) => u.mine) ?? [];
  const others = byAccount(report?.uses.filter((u) => !u.mine) ?? []);

  return (
    <section className="rot" aria-labelledby="usage-h">
      <div className="rot-head">
        <div>
          <h2 id="usage-h">What uses this password</h2>
          <p className="cell-sub">Windows services, scheduled tasks and IIS keep their own copy of an account&apos;s password and stop working when it changes. This lists them on <b className="mono">{host}</b>, through the administrator account. Nothing is changed by looking, and no password is read. Needs a connector on {USAGE_MIN_CONNECTOR} or later and SMB (port 445).</p>
        </div>
        <button type="button" className="btn" disabled={busy || !ready} onClick={() => void look()}>{busy ? "Looking…" : report ? "Look again" : "Look on this server"}</button>
      </div>
      {!ready && <p className="rf-hint">Add the administrator account first, in <b>Administrator rights during sessions</b> above. The switch there can stay off.</p>}
      {busy && <p className="rf-hint" role="status">This can take up to 25 seconds on a server that is far away.</p>}
      {err && <p className="rf-msg bad" role="status">{err}</p>}
      {report && (
        <>
          {report.unread.length > 0 && (
            <div className="rf-msg warn" role="status">
              <p>This list is not complete:</p>
              {report.unread.map((x) => <p key={x}>{x}</p>)}
            </div>
          )}
          {mine.length > 0 ? (
            <>
              <p className="rf-msg warn" role="status">{mine.length === 1 ? "1 thing on this server uses" : `${mine.length} things on this server use`} the password of {username}. {rotating ? "Rotation is on: enter the new password in each of them after every change, or give them an account of their own." : "Before you turn rotation on, give each of them an account of its own, or enter the new password there after every change."}</p>
              <ul className="usage-list" aria-label={`Uses of ${username}`}>{mine.map((u, i) => <Row key={i} u={u} />)}</ul>
            </>
          ) : (
            <p className={report.unread.length ? "rf-hint" : "rf-msg ok"} role="status">{report.unread.length ? `Nothing that uses ${username} was found in what could be read.` : `No service, scheduled task or IIS setting on this server uses ${username}.`}</p>
          )}
          {others.length > 0 && (
            <details>
              <summary>{others.length === 1 ? "1 other account" : `${others.length} other accounts`} on this server</summary>
              {others.map((g) => (
                <div key={g.account}>
                  <p className="cell-sub"><b className="mono">{g.account}</b></p>
                  <ul className="usage-list" aria-label={`Uses of ${g.account}`}>{g.uses.map((u, i) => <Row key={i} u={u} />)}</ul>
                </div>
              ))}
            </details>
          )}
          <p className="rf-hint">Not looked at: other servers, COM+ applications, and passwords written into scripts or a program&apos;s own settings.</p>
        </>
      )}
    </section>
  );
}
