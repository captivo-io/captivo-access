"use client";

import { useState } from "react";

type PreviewResult = {
  ok: boolean;
  error?: string;
  found?: boolean;
  displayName?: string | null;
  groups?: string[];
  decision?: { deprovision: boolean; role: string | null; grantSiteIds: string[] } | null;
  /** Which directory a sign-in would use, and why. */
  directory?: string;
  why?: string;
  ambiguous?: boolean;
  directories?: string[];
  checked?: string[];
};

const ROLE_LABEL: Record<string, string> = { ADMIN: "Admin", OPERATOR: "Operator", AUDITOR: "Auditor" };

/** "CN=Captivo-Admins,OU=Groups,DC=corp" → "Captivo-Admins" for the short list; the full DN stays in the title. */
function groupName(dn: string): string {
  const m = /^\s*CN=([^,]+)/i.exec(dn);
  return m ? m[1] : dn;
}

/** Card 3: 05 · Test resolve, a dry run of what a sign-in would do. */
export function ResolvePreview({ directoryId, sites }: { directoryId: string; sites: { id: string; name: string }[] }) {
  const [email, setEmail] = useState("");
  const [scope, setScope] = useState<"this" | "chain">("this");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PreviewResult | null>(null);
  const siteName = (id: string) => sites.find((s) => s.id === id)?.name ?? "Deleted resource";

  async function run(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch("/api/admin/directories/resolve-preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: email.trim(), ...(scope === "this" ? { directoryId } : {}) }),
      });
      setResult(await res.json().catch(() => ({ ok: false, error: "Request failed." })));
    } catch {
      setResult({ ok: false, error: "Request failed." });
    } finally {
      setBusy(false);
    }
  }

  const can = !!result?.ok && !!result.found && !result.ambiguous && !result.decision?.deprovision;
  const groups = result?.groups ?? [];

  return (
    <section className="dr-card">
      <div className="dr-card-head col">
        <span className="dr-sec">05 · VERIFY</span>
        <b className="dr-card-title">Test resolve</b>
        <span className="dr-card-sub">Preview what a user would get on sign-in. Nothing is changed.</span>
        <div className="seg" role="group" aria-label="Directories to ask">
          <button type="button" className={scope === "this" ? "seg-opt on" : "seg-opt"} aria-pressed={scope === "this"} onClick={() => setScope("this")}>This directory</button>
          <button type="button" className={scope === "chain" ? "seg-opt on" : "seg-opt"} aria-pressed={scope === "chain"} onClick={() => setScope("chain")}>As a sign-in would</button>
        </div>
      </div>
      <form className="dr-resolve" onSubmit={run}>
        <input className="input mono" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="user@corp.local" aria-label="Email to resolve" required />
        <button type="submit" className="btn" disabled={busy}>{busy && <span className="dr-spin" aria-hidden="true" />}{busy ? "Resolving…" : "Resolve"}</button>
      </form>
      {result && !result.ok && <p className="notice error dr-resolve-err" role="alert">{result.error}</p>}
      {result?.ok && (
        <div className={can ? "dr-result ok" : "dr-result bad"} role="status">
          <b className="dr-result-h">{result.ambiguous ? "! Found in several directories" : can ? "✓ Can sign in" : result.found ? "× No mapped group" : scope === "chain" ? "× Not found in any directory" : "× Not found in the directory"}</b>
          {result.ambiguous ? (
            <div className="dr-kv"><span>Directories</span><span>{(result.directories ?? []).join(", ")}: a sign-in changes nothing until you set this person&apos;s directory on the People page, or give each directory its email domains.</span></div>
          ) : result.directory ? (
            <div className="dr-kv"><span>Directory</span><span><b>{result.directory}</b>{result.why ? ` · ${result.why}` : ""}</span></div>
          ) : result.checked?.length ? (
            <div className="dr-kv"><span>Asked</span><span>{result.checked.join(", ")}</span></div>
          ) : null}
          <div className="dr-kv"><span>User</span><span>{result.displayName || email}</span></div>
          <div className="dr-kv"><span>Groups</span>
            <span className="mono">{groups.length === 0 ? "—" : groups.map((g, i) => <span key={g} title={g}>{i ? ", " : ""}{groupName(g)}</span>)}</span>
          </div>
          {can && (
            <>
              <div className="dr-kv"><span>Role</span><span>{result.decision?.role ? ROLE_LABEL[result.decision.role] ?? result.decision.role : "Unchanged (no role group)"}</span></div>
              <div className="dr-kv"><span>Resources</span><span>{result.decision?.grantSiteIds.length ? result.decision.grantSiteIds.map(siteName).join(", ") : "—"}</span></div>
            </>
          )}
          <div className="dr-kv"><span>Result</span>
            <span>{result.ambiguous ? "Nothing changes at sign-in." : can ? "Role and access are reconciled like this on sign-in." : "Sign-in is denied; a directory user is disabled."}</span>
          </div>
          <span className="dr-result-foot">Preview · no changes were made</span>
        </div>
      )}
    </section>
  );
}
