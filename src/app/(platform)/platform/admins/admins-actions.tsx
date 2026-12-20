"use client";

import { useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import { useTimezone } from "@/app/(app)/_shell/timezone-context";
import { CardHead, Empty, Tag, Td } from "../../_shell/ui";
import { errorText, displayDate, pfFetch, usePlatform } from "../../_shell/client";
import { useConfirmAction } from "../../_shell/confirm";

export interface OperatorJSON { id: string; name: string; email: string; status: string; passkeys: number; sessions: number; createdAt: string }
export interface InviteJSON { id: string; email: string; name: string; expiresAt: string; fresh?: boolean }

const COLS = { who: { flex: "2 1 240px" }, status: { flex: "0 0 110px" }, keys: { flex: "0 0 130px" }, sessions: { flex: "0 0 90px" }, since: { flex: "0 0 110px" }, act: { flex: "0 0 220px", display: "flex", gap: 8, justifyContent: "flex-end" } } satisfies Record<string, React.CSSProperties>;

function expiresIn(iso: string, now: number): string {
  const ms = new Date(iso).getTime() - now;
  if (ms <= 0) return "expired";
  const h = Math.round(ms / 3600_000);
  if (h < 48) return `expires in ${h} hour${h === 1 ? "" : "s"}`;
  const d = Math.round(h / 24);
  return `expires in ${d} day${d === 1 ? "" : "s"}`;
}

/**
 * Platform admins (README §5.6). End sessions and Revoke are confirmed; the
 * server insists on it as well. Invite links are shown once: tokens are stored
 * hashed, so "Copy new link" mints a replacement and the old link stops working.
 */
export function AdminsView({ meId, operators, invites: initialInvites }: { meId: string; operators: OperatorJSON[]; invites: InviteJSON[] }) {
  const router = useRouter();
  const tz = useTimezone();
  const { toast } = usePlatform();
  const { confirm, dialog } = useConfirmAction();
  const [busy, setBusy] = useState<string | null>(null);
  const [invites, setInvites] = useState<InviteJSON[]>(initialInvites);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { setInvites(initialInvites); }, [initialInvites]);
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(id); }, []);

  async function endSessions(o: OperatorJSON) {
    const self = o.id === meId;
    const ok = await confirm({
      title: self ? "End your other sessions" : "End sessions",
      message: self ? "Sign out every other browser and device where you are signed in to the platform console. This one stays signed in." : `Sign ${o.email} out of the platform console everywhere? They will have to sign in again.`,
      confirmLabel: "End sessions",
    });
    if (!ok) return;
    setBusy(`end:${o.id}`);
    const r = await pfFetch<{ sessions: number }>(`/api/platform/admins/${o.id}/logout`, { method: "POST", body: { confirm: true } });
    setBusy(null);
    if (!r.ok) { toast(errorText(r.body.error, r.status), "bad"); return; }
    toast(self ? `Other sessions ended (${r.body.sessions})` : `Sessions ended (${r.body.sessions})`);
    router.refresh();
  }
  async function remove(o: OperatorJSON) {
    if (!(await confirm({ title: "Remove operator", message: `Remove ${o.email} as a platform operator? Their passkeys and sessions are deleted.`, confirmLabel: "Remove", typeToConfirm: o.email }))) return;
    setBusy(`rm:${o.id}`);
    const r = await pfFetch(`/api/platform/admins/${o.id}`, { method: "DELETE", body: { confirm: true } });
    setBusy(null);
    if (!r.ok) { toast(errorText(r.body.error, r.status), "bad"); return; }
    toast("Operator removed");
    router.refresh();
  }
  async function revoke(i: InviteJSON) {
    if (!(await confirm({ title: "Revoke invite", message: `Revoke the invite for ${i.email}? The link stops working at once.`, confirmLabel: "Revoke" }))) return;
    setBusy(`rv:${i.id}`);
    const r = await pfFetch(`/api/platform/admins/invites/${i.id}`, { method: "DELETE", body: { confirm: true } });
    setBusy(null);
    if (!r.ok) { toast(errorText(r.body.error, r.status), "bad"); return; }
    setInvites((l) => l.filter((x) => x.id !== i.id));
    toast("Invite revoked");
    router.refresh();
  }
  async function newLink(i: InviteJSON) {
    setBusy(`ln:${i.id}`);
    const r = await pfFetch<{ id: string; inviteUrl: string }>(`/api/platform/admins/invites/${i.id}/link`, { method: "POST", body: {} });
    setBusy(null);
    if (!r.ok) { toast(errorText(r.body.error, r.status), "bad"); return; }
    try { await navigator.clipboard.writeText(r.body.inviteUrl); toast("Invite link copied · the previous link no longer works"); }
    catch { window.prompt("Copy the new invite link:", r.body.inviteUrl); }
    setInvites((l) => l.map((x) => (x.id === i.id ? { ...x, id: r.body.id } : x)));
    router.refresh();
  }

  return (
    <>
      <section className="pc-card" aria-labelledby="pc-ops-h">
        <CardHead id="pc-ops-h" icon="shield" tone="blue" title="Operators" description="They sign in at the platform console host; every action is recorded in the platform audit chain." right={<span className="pc-mono pc-muted" style={{ fontSize: 11 }}>{operators.length} account{operators.length === 1 ? "" : "s"}</span>} />
        <div className="pc-table" role="table" aria-label="Operators">
          <div className="pc-th" role="row">
            <span role="columnheader" style={COLS.who}>Operator</span><span role="columnheader" style={COLS.status}>Status</span><span role="columnheader" style={COLS.keys}>Passkeys</span>
            <span role="columnheader" style={COLS.sessions}>Sessions</span><span role="columnheader" style={COLS.since}>Since</span><span role="columnheader" style={COLS.act}><span className="pc-sr">Actions</span></span>
          </div>
          {operators.map((o) => (
            <div key={o.id} className="pc-tr" role="row">
              <Td style={COLS.who} className="wide">
                <div className="pc-who">
                  <span className="pc-avatar" aria-hidden="true">{(o.name.split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join("") || "?").toUpperCase()}</span>
                  <div><b style={{ fontWeight: 600 }}>{o.name}</b>{o.id === meId ? <> <Tag tone="muted" className="nodot">YOU</Tag></> : null}<span className="pc-sub">{o.email}</span></div>
                </div>
              </Td>
              <Td label="Status" style={COLS.status}><Tag tone={o.status === "ACTIVE" ? "ok" : "muted"}>{o.status}</Tag></Td>
              <Td label="Passkeys" style={COLS.keys}>{o.passkeys === 0 ? <Tag tone="warn" title="No passkey registered">NO PASSKEY</Tag> : <Tag tone="ok">{o.passkeys} passkey{o.passkeys === 1 ? "" : "s"}</Tag>}</Td>
              <Td label="Sessions" style={COLS.sessions}>{o.sessions}</Td>
              <Td label="Since" style={COLS.since}><span className="pc-mono pc-small">{displayDate(o.createdAt, tz)}</span></Td>
              <Td style={COLS.act}>
                <button type="button" className="pc-btn sm" disabled={!!busy || o.sessions === 0 || (o.id === meId && o.sessions <= 1)} onClick={() => void endSessions(o)}>{busy === `end:${o.id}` ? "Ending…" : "End sessions"}</button>
                {o.id !== meId ? <button type="button" className="pc-btn sm danger" disabled={!!busy || operators.length <= 1} onClick={() => void remove(o)}>Remove</button> : null}
              </Td>
            </div>
          ))}
        </div>
      </section>
      <div className="pc-grid">
        <InviteCard onCreated={(i) => { setInvites((l) => [{ ...i, fresh: true }, ...l]); router.refresh(); }} />
        <section className="pc-card" aria-labelledby="pc-inv-h">
          <CardHead id="pc-inv-h" icon="key" tone="amber" title="Open invites" right={<span className="pc-mono pc-muted" style={{ fontSize: 11 }}>{invites.length}</span>} />
          {invites.length === 0 ? <Empty title="No open invites" text="Invites you create wait here until they are accepted." /> : (
            <div className="pc-rows">
              {invites.map((i) => (
                <div key={i.id} className={`pc-feed-row${i.fresh ? " new" : ""}`} style={{ alignItems: "center", flexWrap: "wrap" }}>
                  <div className="pc-feed-main" style={{ minWidth: 180 }}>
                    <div className="pc-feed-t">{i.email}</div>
                    <div className="pc-feed-m"><span>{i.name !== i.email ? `${i.name} · ` : ""}{expiresIn(i.expiresAt, now)}</span></div>
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button type="button" className="pc-btn sm" disabled={!!busy} onClick={() => void newLink(i)} title="Invite links are stored hashed; this makes a new one and the previous link stops working.">{busy === `ln:${i.id}` ? "Copying…" : "Copy new link"}</button>
                    <button type="button" className="pc-btn sm danger" disabled={!!busy} onClick={() => void revoke(i)}>{busy === `rv:${i.id}` ? "Revoking…" : "Revoke"}</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
      {dialog}
    </>
  );
}

function InviteCard({ onCreated }: { onCreated: (i: InviteJSON) => void }) {
  const { toast } = usePlatform();
  const ids = { email: useId(), name: useId() };
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setErr("Enter a valid e-mail address."); return; }
    setBusy(true); setErr(null); setLink(null);
    const r = await pfFetch<{ id: string; inviteUrl: string; expiresAt: string }>("/api/platform/admins", { method: "POST", body: { email: email.trim(), name: name.trim() } });
    setBusy(false);
    if (!r.ok) { setErr(errorText(r.body.error, r.status)); return; }
    setLink(r.body.inviteUrl);
    onCreated({ id: r.body.id, email: email.trim().toLowerCase(), name: name.trim() || email.trim().toLowerCase(), expiresAt: r.body.expiresAt });
    setEmail(""); setName("");
    toast("Invite created");
  }
  return (
    <section className="pc-card" aria-labelledby="pc-invite-h">
      <CardHead id="pc-invite-h" icon="users" tone="violet" title="Invite an operator" description="They accept at the platform host and sign in there. The link is not e-mailed; send it yourself." />
      <form className="pc-card-body pc-form" onSubmit={submit} noValidate>
        <div className="pc-field"><label htmlFor={ids.email}>E-mail</label><input id={ids.email} className="pc-input" type="email" placeholder="name@captivo.io" value={email} onChange={(e) => setEmail(e.target.value)} aria-invalid={!!err} autoComplete="off" /></div>
        <div className="pc-field"><label htmlFor={ids.name}>Name (optional)</label><input id={ids.name} className="pc-input" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" /></div>
        {err ? <p className="pc-small" role="alert" style={{ color: "var(--bad)", margin: 0 }}>{err}</p> : null}
        {link ? (
          <div className="pc-url" role="status"><code>{link}</code>
            <button type="button" className="pc-btn sm" onClick={() => { void navigator.clipboard?.writeText(link).then(() => toast("Invite link copied"), () => toast("Copy failed", "bad")); }}>Copy link</button>
          </div>
        ) : null}
        <div><button type="submit" className="pc-btn primary" disabled={busy}>{busy ? "Creating…" : "Create invite"}</button></div>
      </form>
    </section>
  );
}
