"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { addConnectors, moveConnector, resolveConnectorBinding } from "@/lib/directory/connector-selection";
import { TEST_STEPS, readDirectoryTest, pemState, type TestOutcome } from "@/lib/directory/test-steps";
import { directoryInputMessage } from "@/lib/directory/shape";

type Security = "PLAIN" | "STARTTLS" | "LDAPS";
type UserAttribute = "mail" | "upn" | "mail_or_upn";
export type DirectoryInitial = {
  name: string;
  enabled: boolean;
  domain: string;
  netbiosName: string;
  upnSuffixes: string[];
  emailDomains: string[];
  userAttribute: UserAttribute;
  priority: number;
  connectorIds: string[];
  host: string;
  port: number;
  security: Security;
  insecureSkipVerify: boolean;
  caCertPem: string;
  baseDN: string;
  bindDN: string;
  hasBindPassword: boolean;
};
export type ConnectorOption = { id: string; name: string; online: boolean };
export type ConnectorGroupOption = { id: string; name: string; memberIds: string[] };

const SECURITY: { key: Security; label: string; port: number; sub: string; bad?: boolean }[] = [
  { key: "LDAPS", label: "LDAPS", port: 636, sub: "Recommended · TLS from the start" },
  { key: "STARTTLS", label: "STARTTLS", port: 389, sub: "Upgrades 389 to TLS" },
  { key: "PLAIN", label: "Unencrypted", port: 389, sub: "Not recommended · password sent in clear", bad: true },
];
const USER_ATTRIBUTES: { key: UserAttribute; label: string; sub: string }[] = [
  { key: "mail", label: "Email (mail)", sub: "The sign-in email is the user's mail attribute" },
  { key: "upn", label: "UPN", sub: "The sign-in email is the userPrincipalName" },
  { key: "mail_or_upn", label: "Either", sub: "Labs where the UPN equals the email" },
];
const STEP_MS = 550;

type Run = { phase: "running"; at: number } | { phase: "done"; outcome: TestOutcome; at: number; via: string | null };

/** Card 1: the switch, 01 · DIRECTORY, 02 · CONNECTION, 03 · SERVICE ACCOUNT, the connection test and Save. */
export function ConnectionCard({
  directoryId, initial, connectors, groups, lastTestOk, lastTestDetail, onSaved, onTested,
}: {
  /** null: a new directory, created on the first save. */
  directoryId: string | null;
  initial: DirectoryInitial;
  connectors: ConnectorOption[];
  groups: ConnectorGroupOption[];
  lastTestOk: boolean | null;
  lastTestDetail: string | null;
  onSaved: (s: { configured: boolean; enabled: boolean; changedConnection: boolean }) => void;
  onTested: (ok: boolean) => void;
}) {
  const router = useRouter();
  const binding = resolveConnectorBinding(initial.connectorIds, connectors);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [name, setName] = useState(initial.name);
  const [domain, setDomain] = useState(initial.domain);
  const [netbiosName, setNetbiosName] = useState(initial.netbiosName);
  const [upnSuffixes, setUpnSuffixes] = useState(initial.upnSuffixes.join(", "));
  const [emailDomains, setEmailDomains] = useState(initial.emailDomains.join(", "));
  const [userAttribute, setUserAttribute] = useState<UserAttribute>(initial.userAttribute);
  const [connectorIds, setConnectorIds] = useState<string[]>(binding.ids);
  const [host, setHost] = useState(initial.host);
  const [port, setPort] = useState(String(initial.port));
  const [security, setSecurity] = useState<Security>(initial.security);
  const [insecureSkipVerify, setInsecureSkipVerify] = useState(initial.insecureSkipVerify);
  const [caCertPem, setCaCertPem] = useState(initial.caCertPem);
  const [baseDN, setBaseDN] = useState(initial.baseDN);
  const [bindDN, setBindDN] = useState(initial.bindDN);
  const [bindPassword, setBindPassword] = useState("");
  const [hasPassword, setHasPassword] = useState(initial.hasBindPassword);
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [run, setRun] = useState<Run | null>(null);
  const [tick, setTick] = useState(0);
  const connection = (v: { connectorIds: string[]; host: string; port: string; security: Security; insecureSkipVerify: boolean; caCertPem: string; baseDN: string; bindDN: string }) => JSON.stringify(v);
  const lastSaved = useRef(connection({ connectorIds: binding.ids, host: initial.host, port: String(initial.port), security: initial.security, insecureSkipVerify: initial.insecureSkipVerify, caCertPem: initial.caCertPem, baseDN: initial.baseDN, bindDN: initial.bindDN }));

  const pem = pemState(caCertPem);
  const tls = security !== "PLAIN";
  const byId = new Map(connectors.map((c) => [c.id, c]));
  const unbound = connectors.filter((c) => !connectorIds.includes(c.id));

  // While the test runs, light the steps one by one; the real answer decides where it stops.
  useEffect(() => {
    if (run?.phase !== "running") return;
    const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return;
    const t = setInterval(() => setTick((n) => Math.min(n + 1, TEST_STEPS.length - 1)), STEP_MS);
    return () => clearInterval(t);
  }, [run?.phase]);

  function conn() {
    return { connectorIds, host: host.trim(), port: port.trim(), security, insecureSkipVerify: tls && insecureSkipVerify, caCertPem: tls ? caCertPem : "", baseDN: baseDN.trim(), bindDN: bindDN.trim() };
  }
  function all() {
    return { ...conn(), name: name.trim(), enabled, domain: domain.trim(), netbiosName: netbiosName.trim(), upnSuffixes, emailDomains, userAttribute };
  }

  async function save(): Promise<boolean> {
    setBusy("save");
    setError(null);
    setSavedNote(null);
    const c = conn();
    const body = { ...all(), port: Number(c.port) || (security === "LDAPS" ? 636 : 389), priority: initial.priority, bindPassword: bindPassword || undefined };
    try {
      const res = await fetch(directoryId ? `/api/admin/directories/${directoryId}` : "/api/admin/directories", {
        method: directoryId ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string; id?: string };
      if (!res.ok) {
        setError(directoryInputMessage(j.error ?? ""));
        return false;
      }
      if (!directoryId && j.id) {
        router.replace(`/admin/directory/${j.id}`);
        return true;
      }
      const snapshot = connection(c);
      const changedConnection = snapshot !== lastSaved.current || !!bindPassword;
      lastSaved.current = snapshot;
      if (bindPassword) setHasPassword(true);
      setBindPassword("");
      setSavedNote("Saved · just now");
      onSaved({ configured: !!(c.connectorIds.length && c.host && c.baseDN && c.bindDN), enabled, changedConnection });
      router.refresh();
      return true;
    } catch {
      setError("Couldn't save. Check your connection and try again.");
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    if (!directoryId) return;
    // The test runs on the saved settings, so unsaved edits are saved first.
    if ((connection(conn()) !== lastSaved.current || bindPassword) && !(await save())) return;
    setBusy("test");
    setTick(0);
    setRun({ phase: "running", at: Date.now() });
    try {
      const res = await fetch(`/api/admin/directories/${directoryId}/test`, { method: "POST", headers: { "Content-Type": "application/json" } });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; baseDnFound?: boolean; error?: string; connector?: string | null };
      const outcome = readDirectoryTest(j);
      setRun({ phase: "done", outcome, at: Date.now(), via: j.connector ?? null });
      onTested(outcome.ok);
    } catch {
      const outcome = readDirectoryTest({ ok: false, error: "The directory test request failed." });
      setRun({ phase: "done", outcome, at: Date.now(), via: null });
      onTested(false);
    } finally {
      setBusy(null);
    }
  }

  function pickSecurity(s: (typeof SECURITY)[number]) {
    setSecurity(s.key);
    setPort(String(s.port));
  }

  if (connectors.length === 0) {
    return (
      <section className="dr-card">
        <div className="dr-card-head"><span className="dr-head-t"><b>Directory</b><span>Add a connector first: a directory is reached through one.</span></span></div>
      </section>
    );
  }

  const tlsDetail = !tls ? "unencrypted" : insecureSkipVerify ? "verification skipped" : null;
  const stepDetail = (i: number): string | null => {
    if (i === 0 && run?.phase === "done" && run.via) return run.via;
    if (i === 1 && host.trim()) return `${host.trim()}:${port.trim() || (security === "LDAPS" ? "636" : "389")}`;
    if (i === 2) return tlsDetail;
    if (i === 3 && bindDN.trim()) return bindDN.trim();
    return null;
  };

  return (
    <section className="dr-card">
      <div className="dr-card-head">
        <span className="dr-head-t">
          <b>{name.trim() || "New directory"}<span className={enabled ? "dr-state on" : "dr-state"}>{enabled ? "On" : "Off"}</span></b>
          <span>When off, the settings below are kept but sign-ins do not consult this directory.{enabled !== initial.enabled && " Save to apply."}</span>
        </span>
        <button type="button" role="switch" aria-checked={enabled} aria-label="Use this directory at sign-in" className={enabled ? "toggle on" : "toggle"} onClick={() => setEnabled((v) => !v)}><span /></button>
      </div>

      <form className="dr-body" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <span className="dr-sec">01 · DIRECTORY</span>
        <div className="dr-row two">
          <label className="dr-field"><span className="dr-label">Name</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="acme.local" maxLength={80} />
          </label>
          <label className="dr-field"><span className="dr-label">DNS domain</span>
            <input className="input mono" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="acme.local (empty: from the base DN)" spellCheck={false} />
          </label>
        </div>
        <div className="dr-row two">
          <label className="dr-field"><span className="dr-label">NetBIOS name <span className="t-muted dr-opt">(optional)</span></span>
            <input className="input mono" value={netbiosName} onChange={(e) => setNetbiosName(e.target.value.toUpperCase())} placeholder="ACME" maxLength={15} spellCheck={false} />
          </label>
          <label className="dr-field"><span className="dr-label">Other UPN suffixes <span className="t-muted dr-opt">(optional)</span></span>
            <input className="input mono" value={upnSuffixes} onChange={(e) => setUpnSuffixes(e.target.value)} placeholder="acme.com, corp.acme.com" spellCheck={false} />
          </label>
        </div>
        <label className="dr-field"><span className="dr-label">Sign-in email domains <span className="t-muted dr-opt">(optional)</span></span>
          <input className="input mono" value={emailDomains} onChange={(e) => setEmailDomains(e.target.value)} placeholder="acme.com" spellCheck={false} />
          <span className="dr-hint">A person whose email is in one of these domains is looked up here first. With several directories, this keeps each sign-in to the right one; otherwise every directory is asked.</span>
        </label>
        <div className="dr-field">
          <span className="dr-label">Find the signing-in person by</span>
          <div className="dr-radios" role="radiogroup" aria-label="Find the signing-in person by">
            {USER_ATTRIBUTES.map((a) => (
              <button key={a.key} type="button" role="radio" aria-checked={userAttribute === a.key} className={userAttribute === a.key ? "dr-radio on" : "dr-radio"} onClick={() => setUserAttribute(a.key)}>
                <span className="dr-radio-h">{a.label}</span>
                <span className="dr-radio-s">{a.sub}</span>
              </button>
            ))}
          </div>
        </div>

        <span className="dr-divider" />
        <span className="dr-sec">02 · CONNECTION</span>

        <div className="dr-field">
          <span className="dr-label">Connectors that reach this directory, in failover order</span>
          {connectorIds.length === 0 ? (
            <span className="dr-warn">No connector yet. Only the connectors listed here are given this directory&apos;s service account and its password reset account.</span>
          ) : (
            <ol className="dr-bind">
              {connectorIds.map((id, i) => {
                const c = byId.get(id)!;
                return (
                  <li key={id} className="dr-conn-opt on">
                    <span className={c.online ? "dr-dot on" : "dr-dot"} aria-hidden="true" />
                    <b>{c.name}</b>
                    <span className="mono t-muted">{i === 0 ? "first" : `then ${i + 1}`} · {c.online ? "online" : "offline"}</span>
                    <button type="button" className="btn sm" aria-label={`Move ${c.name} up`} disabled={i === 0} onClick={() => setConnectorIds((v) => moveConnector(v, id, -1))}>↑</button>
                    <button type="button" className="btn sm" aria-label={`Move ${c.name} down`} disabled={i === connectorIds.length - 1} onClick={() => setConnectorIds((v) => moveConnector(v, id, 1))}>↓</button>
                    <button type="button" className="btn sm" aria-label={`Remove ${c.name}`} onClick={() => setConnectorIds((v) => v.filter((x) => x !== id))}>×</button>
                  </li>
                );
              })}
            </ol>
          )}
          {unbound.length > 0 && (
            <div className="dr-conn-list" role="group" aria-label="Add a connector">
              {unbound.map((c) => (
                <button key={c.id} type="button" className="dr-conn-opt" onClick={() => setConnectorIds((v) => addConnectors(v, [c.id]))}>
                  <span className={c.online ? "dr-dot on" : "dr-dot"} aria-hidden="true" />
                  <b>+ {c.name}</b>
                  <span className="mono t-muted">{c.online ? "online" : "offline"}</span>
                </button>
              ))}
            </div>
          )}
          {groups.filter((g) => g.memberIds.some((m) => byId.has(m) && !connectorIds.includes(m))).map((g) => (
            <button key={g.id} type="button" className="btn sm dr-addgroup" onClick={() => setConnectorIds((v) => addConnectors(v, g.memberIds.filter((m) => byId.has(m))))}>Add the members of {g.name}</button>
          ))}
          {binding.missing > 0 && (
            <span className="dr-warn">A connector saved before no longer exists or was revoked and was taken off this list. Save to apply.</span>
          )}
        </div>

        <div className="dr-row hp">
          <label className="dr-field"><span className="dr-label">Host</span>
            <input className="input mono" value={host} onChange={(e) => setHost(e.target.value)} placeholder="dc01.corp.example.com" spellCheck={false} />
          </label>
          <label className="dr-field"><span className="dr-label">Port</span>
            <input className="input mono" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, ""))} />
          </label>
        </div>

        <div className="dr-field">
          <span className="dr-label">Security</span>
          <div className="dr-radios" role="radiogroup" aria-label="Security">
            {SECURITY.map((s) => (
              <button key={s.key} type="button" role="radio" aria-checked={security === s.key} className={security === s.key ? "dr-radio on" : "dr-radio"} onClick={() => pickSecurity(s)}>
                <span className="dr-radio-h">{s.label}<span className="mono">{s.port}</span></span>
                <span className={s.bad ? "dr-radio-s bad" : "dr-radio-s"}>{s.sub}</span>
              </button>
            ))}
          </div>
          {!tls && <span className="dr-warn">Unencrypted: the service account&apos;s password crosses the connector and your network in the clear. Use LDAPS or STARTTLS outside a lab.</span>}
        </div>

        {tls && (
          <>
            <label className="dr-field">
              <span className="dr-label sp">
                <span>CA certificate (PEM) <span className="t-muted dr-opt">(optional)</span></span>
                <span className={`mono dr-pem ${pem}`}>{pem === "none" ? "system trust store" : pem === "ok" ? "✓ Valid PEM" : "PEM not recognised"}</span>
              </span>
              <textarea className="textarea mono dr-pem-ta" rows={4} value={caCertPem} onChange={(e) => setCaCertPem(e.target.value)} spellCheck={false}
                placeholder={"-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----"} />
              <span className="dr-hint">Paste your internal CA or the directory&apos;s self-signed certificate so the TLS connection is verified securely. Leave empty to use the system trust store.</span>
            </label>
            <label className={insecureSkipVerify ? "dr-skip on" : "dr-skip"}>
              <input type="checkbox" checked={insecureSkipVerify} onChange={(e) => setInsecureSkipVerify(e.target.checked)} />
              <span><b>Skip TLS certificate verification</b>
                <span>{insecureSkipVerify ? "Verification is off. The connection is open to interception; use only for testing." : "Insecure: accepts any certificate. Paste the CA certificate instead."}</span>
              </span>
            </label>
          </>
        )}

        <span className="dr-divider" />
        <span className="dr-sec">03 · SERVICE ACCOUNT</span>

        <label className="dr-field"><span className="dr-label">Base DN</span>
          <input className="input mono" value={baseDN} onChange={(e) => setBaseDN(e.target.value)} placeholder="DC=corp,DC=example,DC=com" spellCheck={false} />
        </label>
        <div className="dr-row two">
          <label className="dr-field"><span className="dr-label">Bind user (service account)</span>
            <input className="input mono" value={bindDN} onChange={(e) => setBindDN(e.target.value)} placeholder="captivo@corp.example.com" spellCheck={false} autoComplete="off" />
          </label>
          <label className="dr-field"><span className="dr-label">Password</span>
            <span className="dr-pw">
              <input className="input" type={showPw ? "text" : "password"} value={bindPassword} onChange={(e) => setBindPassword(e.target.value)}
                placeholder={hasPassword ? "•••••••• (unchanged)" : ""} autoComplete="new-password" />
              <button type="button" className="dr-pw-btn mono" onClick={() => setShowPw((v) => !v)}>{showPw ? "HIDE" : "SHOW"}</button>
            </span>
          </label>
        </div>
        <span className="dr-hint">For Active Directory a UPN <code>user@domain</code> / <code>DOMAIN\user</code> works and is simpler than a full DN. OpenLDAP needs the full bind DN: <code>CN=…,DC=…</code></span>

        {run && (
          <div className={run.phase === "running" ? "dr-test" : run.outcome.ok ? "dr-test ok" : "dr-test bad"} role="status" aria-live="polite">
            {TEST_STEPS.map((label, i) => {
              let state: "wait" | "run" | "ok" | "bad" | "skip";
              if (run.phase === "running") state = i < tick ? "ok" : i === tick ? "run" : "wait";
              else if (run.outcome.failedAt === null || i < run.outcome.failedAt) state = "ok";
              else if (i === run.outcome.failedAt) state = "bad";
              else state = "skip";
              const label2 = i === 2 && !tls ? "TLS handshake (none: unencrypted)" : label;
              const detail = state === "bad" ? null : run.phase === "done" ? stepDetail(i) : null;
              return (
                <div key={label} className={`dr-step ${state}`}>
                  <span className="dr-step-dot" aria-hidden="true">{state === "ok" ? "✓" : state === "bad" ? "×" : ""}</span>
                  <span className="dr-step-l">{label2}{state === "skip" && <span className="t-muted"> · not run</span>}</span>
                  {detail && <span className="mono dr-step-d">{detail}</span>}
                </div>
              );
            })}
            {run.phase === "done" && run.outcome.message && <p className="dr-test-msg">{run.outcome.message}</p>}
          </div>
        )}
        {!run && lastTestOk === false && lastTestDetail && (
          <p className="dr-test-last">Last test failed: {lastTestDetail}</p>
        )}
        {error && <p className="notice error" role="alert">{error}</p>}
      </form>

      <div className="dr-foot">
        <button type="button" className="btn primary" disabled={busy !== null} onClick={() => void save()}>{busy === "save" ? "Saving…" : directoryId ? "Save" : "Add directory"}</button>
        <button type="button" className="btn" disabled={busy !== null || !directoryId || connectorIds.length === 0} onClick={() => void test()} title={directoryId ? undefined : "Add the directory first"}>
          {busy === "test" && <span className="dr-spin" aria-hidden="true" />}Test connection
        </button>
        {savedNote && <span className="dr-saved">{savedNote}</span>}
      </div>
    </section>
  );
}
