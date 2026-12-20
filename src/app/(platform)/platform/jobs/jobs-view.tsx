"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTimezone } from "@/app/(app)/_shell/timezone-context";
import { CardHead, Empty, HealthPair, PfIcon, Tag, Td } from "../../_shell/ui";
import { agoText, errorText, displayDate, pfFetch, useNow, usePlatform } from "../../_shell/client";

export interface NamespaceJSON { id: string; slug: string; name: string; host: string | null; addresses: string[]; dns: string | null; cert: string | null; certExpiresAt: string | null; certDaysLeft: number | null; certLifeLeft: number | null; problems: string[] }
export interface JobRowJSON { id: string; slug: string; name: string; suspended: boolean; siteHealth: string | null; daily: (string | null)[] }
export interface DomainJSON { siteId: string; hostname: string; tenantSlug: string; tenantName: string; siteName: string; verified: boolean; probeOk: boolean | null }

const DAILY = ["audit-retention", "recording-retention", "audit-anchor"];
const PAGE = 25;

/** Bar colour for the days a certificate has left: amber under 30, red under 7 (README §5.7). Pure. */
export function certTone(daysLeft: number | null): "ok" | "warn" | "bad" {
  if (daysLeft === null) return "bad";
  return daysLeft < 7 ? "bad" : daysLeft < 30 ? "warn" : "ok";
}

function usePager<T>(rows: T[]) {
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const at = Math.min(page, pages);
  const slice = rows.slice((at - 1) * PAGE, at * PAGE);
  const pager = rows.length > PAGE ? (
    <div className="pc-pager">
      <span>{(at - 1) * PAGE + 1}–{Math.min(at * PAGE, rows.length)} of {rows.length}</span>
      <div>
        <button type="button" className="pc-btn sm" disabled={at <= 1} onClick={() => setPage(at - 1)}>Previous</button>
        <button type="button" className="pc-btn sm" disabled={at >= pages} onClick={() => setPage(at + 1)}>Next</button>
      </div>
    </div>
  ) : null;
  return { slice, pager };
}

const NS = { tenant: { flex: "1 1 150px" }, host: { flex: "2 1 230px" }, ip: { flex: "1 1 130px" }, health: { flex: "0 0 112px" }, cert: { flex: "1.4 1 200px" }, problems: { flex: "1 1 140px" } } satisfies Record<string, React.CSSProperties>;
const JB = { tenant: { flex: "1.4 1 170px" }, job: { flex: "1 1 140px" } } satisfies Record<string, React.CSSProperties>;

export function JobsView({ heartbeatAt, opsAt, version, namespaces, jobs, domains, windows }: { heartbeatAt: string | null; opsAt: string | null; version: string; namespaces: NamespaceJSON[]; jobs: JobRowJSON[]; domains: DomainJSON[]; windows: { heartbeat: number; daily: number } }) {
  const router = useRouter();
  const tz = useTimezone();
  const { live, toast, openTenant } = usePlatform();
  const now = useNow(1000);
  const [probing, setProbing] = useState(false);
  const hb = live?.heartbeatAt ?? heartbeatAt;
  const ops = live?.opsAt ?? opsAt;
  const hbStale = !hb || now - new Date(hb).getTime() > windows.heartbeat;
  const opsStale = !ops || now - new Date(ops).getTime() > windows.daily;
  const problems = namespaces.filter((n) => n.problems.length > 0 || !n.dns).length;
  const unverified = domains.filter((d) => !d.verified).length;
  const ns = usePager(namespaces);
  const jb = usePager(jobs);

  async function probe() {
    setProbing(true);
    const r = await pfFetch<{ probed: number; healthy: number; failing: string[] }>("/api/platform/probe", { method: "POST", body: {} });
    setProbing(false);
    if (!r.ok) { toast(r.status === 429 ? "A probe ran a moment ago. Try again in a few seconds." : errorText(r.body.error, r.status), "bad"); return; }
    toast(r.body.failing.length === 0 ? `All ${r.body.probed} namespaces healthy` : `${r.body.failing.length} of ${r.body.probed} namespaces have a problem`, r.body.failing.length ? "warn" : "ok");
    router.refresh();
  }

  const jobTag = (iso: string | null, windowMs: number, suspended: boolean) => {
    if (!iso) return <Tag tone="muted">never</Tag>;
    const late = !suspended && now - new Date(iso).getTime() > windowMs;
    return <Tag tone={late ? "warn" : "ok"} title={`${iso}${late ? " · missed its window" : ""}`}>{agoText(iso, now)}{late ? " · late" : ""}</Tag>;
  };

  return (
    <>
      <div className="pc-strip">
        <Link href="#jobs" className={`pc-cell${hbStale ? " bad" : ""}`}><span className="pc-cell-k"><i style={{ background: "#2E84F5" }} />Scheduler heartbeat</span><span className="pc-cell-v" aria-live="off">{agoText(hb, now)}</span><span className="pc-cell-n">latest site-health run across tenants</span></Link>
        <Link href="#jobs" className={`pc-cell${opsStale ? " attn" : ""}`}><span className="pc-cell-k"><i style={{ background: "#7A5AF5" }} />Platform ops</span><span className="pc-cell-v">{agoText(ops, now)}</span><span className="pc-cell-n">purge, ops digest (daily)</span></Link>
        <Link href="#namespaces" className={`pc-cell${problems ? " bad" : ""}`}><span className="pc-cell-k"><i style={{ background: "#16C7F0" }} />Provisioning problems</span><span className="pc-cell-v">{problems}</span><span className="pc-cell-n">{namespaces.length} tenant{namespaces.length === 1 ? "" : "s"} probed</span></Link>
        <Link href="#domains" className={`pc-cell${unverified ? " attn" : ""}`}><span className="pc-cell-k"><i style={{ background: "#f2a33a" }} />Custom domains</span><span className="pc-cell-v">{domains.length}</span><span className="pc-cell-n">{unverified} unverified</span></Link>
        <div className="pc-cell" style={{ cursor: "default" }}><span className="pc-cell-k"><i style={{ background: "#12a86b" }} />Manager</span><span className="pc-cell-v">{version}</span><span className="pc-cell-n">running version</span></div>
      </div>

      <section className="pc-card" id="namespaces" aria-labelledby="pc-ns-h" aria-busy={probing}>
        <CardHead id="pc-ns-h" icon="wifi" tone="green" title="Tenant namespaces" description="Wildcard DNS (*.<slug>.<console domain>) must point at this server and the shared certificate must cover it. Probed live, cached for a minute."
          right={<button type="button" className="pc-btn sm" onClick={() => void probe()} disabled={probing} aria-busy={probing}><span className={probing ? "pc-spin" : undefined} style={{ display: "inline-flex" }}><PfIcon name="refresh" size={15} /></span>{probing ? "Probing…" : "Probe now"}</button>} />
        <div className="pc-table" role="table" aria-label="Tenant namespaces">
          <div className="pc-th" role="row">
            <span role="columnheader" style={NS.tenant}>Tenant</span><span role="columnheader" style={NS.host}>Probe host</span><span role="columnheader" style={NS.ip}>Resolves to</span>
            <span role="columnheader" style={NS.health}>Health</span><span role="columnheader" style={NS.cert}>Certificate</span><span role="columnheader" style={NS.problems}>Problems</span>
          </div>
          {namespaces.length === 0 ? <Empty title="No active tenant to probe." text="Suspended and deleted tenants are not probed." /> : ns.slice.map((n) => {
            const tone = certTone(n.certDaysLeft);
            return (
              <div key={n.id} className="pc-tr" role="row">
                <Td style={NS.tenant}><button type="button" className="pc-link" onClick={() => openTenant(n.slug)}>{n.name}</button></Td>
                <Td label="Probe host" style={NS.host}><span className="pc-mono pc-small" style={{ overflowWrap: "anywhere" }}>{n.host ?? "not probed yet"}</span></Td>
                <Td label="Resolves to" style={NS.ip}><span className="pc-mono pc-small">{n.addresses.join(", ") || "—"}</span></Td>
                <Td label="Health" style={NS.health}><HealthPair dns={n.dns} cert={n.cert} probing={probing} /></Td>
                <Td label="Certificate" style={NS.cert}>
                  {n.certExpiresAt ? (
                    <div className="pc-cert">
                      <div className="pc-cert-top"><span className="pc-mono" style={{ color: "var(--fg)" }}>{displayDate(n.certExpiresAt, tz)}</span><span style={tone !== "ok" ? { color: tone === "bad" ? "var(--bad)" : "var(--warn)" } : undefined}>{n.certDaysLeft} days left</span></div>
                      <div className="pc-certbar" role="meter" aria-label="Certificate lifetime left" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((n.certLifeLeft ?? 0) * 100)}>
                        <i className={tone === "ok" ? undefined : tone} style={{ width: `${Math.max(2, Math.round((n.certLifeLeft ?? 0) * 100))}%` }} />
                      </div>
                    </div>
                  ) : <span className="pc-muted pc-small">{n.cert === "mismatch" ? "does not cover the namespace" : n.dns ? "not served" : "—"}</span>}
                </Td>
                <Td label="Problems" style={NS.problems}>{n.problems.length ? <span className="pc-small" style={{ color: "var(--bad)" }}>{n.problems.join(" · ")}</span> : n.dns ? <Tag tone="ok">none</Tag> : <Tag tone="muted">not probed</Tag>}</Td>
              </div>
            );
          })}
        </div>
        {ns.pager}
      </section>

      <section className="pc-card" id="jobs" aria-labelledby="pc-jobs-h">
        <CardHead id="pc-jobs-h" icon="gear" tone="blue" title="Background jobs" description="Last run per tenant. site-health every 5 minutes is the scheduler heartbeat; the others run daily. A job that missed its window is amber." />
        <div className="pc-table" role="table" aria-label="Background jobs">
          <div className="pc-th" role="row">
            <span role="columnheader" style={JB.tenant}>Tenant</span><span role="columnheader" style={JB.job}>site-health</span>
            {DAILY.map((j) => <span key={j} role="columnheader" style={JB.job}>{j}</span>)}
          </div>
          {jobs.length === 0 ? <Empty title="No tenants yet." /> : jb.slice.map((j) => (
            <div key={j.id} className="pc-tr" role="row">
              <Td style={JB.tenant}><button type="button" className="pc-link" onClick={() => openTenant(j.slug)}>{j.name}</button>{j.suspended ? <span className="pc-sub">suspended</span> : null}</Td>
              <Td label="site-health" style={JB.job}>
                {j.siteHealth && !j.suspended && now - new Date(j.siteHealth).getTime() <= windows.heartbeat ? <Tag tone="ok" live>{agoText(j.siteHealth, now)}</Tag> : jobTag(j.siteHealth, windows.heartbeat, j.suspended)}
              </Td>
              {j.daily.map((d, i) => <Td key={DAILY[i]} label={DAILY[i]} style={JB.job}>{jobTag(d, windows.daily, j.suspended)}</Td>)}
            </div>
          ))}
        </div>
        {jb.pager}
      </section>

      <section className="pc-card" id="domains" aria-labelledby="pc-dom-h">
        <CardHead id="pc-dom-h" icon="building" tone="amber" title="Custom domains" description="Tenant-owned domains serving a resource. Certificates are issued by the host provisioning job once verified." />
        {domains.length === 0 ? <Empty title="No custom domains." text="A tenant adds one on a resource; it shows here until it is verified and serving." /> : (
          <div className="pc-table" role="table" aria-label="Custom domains">
            {domains.map((d) => (
              <div key={d.siteId} className="pc-tr" role="row">
                <Td style={{ flex: "2 1 220px" }}><span className="pc-mono pc-small" style={{ overflowWrap: "anywhere" }}>{d.hostname}</span><span className="pc-sub">{d.siteName}</span></Td>
                <Td label="Tenant" style={{ flex: "1 1 150px" }}><button type="button" className="pc-link" onClick={() => openTenant(d.tenantSlug)}>{d.tenantName}</button></Td>
                <Td label="Verified" style={{ flex: "0 0 110px" }}><Tag tone={d.verified ? "ok" : "warn"}>{d.verified ? "verified" : "unverified"}</Tag></Td>
                <Td label="Health" style={{ flex: "0 0 100px" }}>{d.probeOk === null ? <Tag tone="muted">unknown</Tag> : <Tag tone={d.probeOk ? "ok" : "bad"}>{d.probeOk ? "up" : "down"}</Tag>}</Td>
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  );
}
