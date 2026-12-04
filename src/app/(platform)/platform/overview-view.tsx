"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { PlatformStatus } from "@/lib/platform/overview";
import type { ActivityRow } from "@/lib/platform/activity-filter";
import { useTimezone } from "@/app/(app)/_shell/timezone-context";
import { CardHead, Empty, PfIcon, Tag, type PfIconName } from "../_shell/ui";
import { agoText, clock, useNow, usePlatform } from "../_shell/client";

export interface AlertJSON { level: "info" | "warn" | "danger"; kind: string; text: string; href: string | null; tenant: { id: string; slug: string; name: string } | null }

export function NewTenantButton() {
  const { openNewTenant } = usePlatform();
  return <button type="button" className="pc-btn primary" onClick={openNewTenant}><PfIcon name="plus" size={15} /> New tenant</button>;
}

/** A tenant name that opens the drawer. */
export function TenantLink({ tenant, className }: { tenant: { slug: string; name: string }; className?: string }) {
  const { openTenant } = usePlatform();
  return <button type="button" className={`pc-link${className ? ` ${className}` : ""}`} onClick={() => openTenant(tenant.slug)}>{tenant.name}</button>;
}

const MARK: Record<string, string> = { ok: "✓", warn: "!", bad: "!" };

/**
 * The status card (README §5.1): the sentence and its dot on the left, the five
 * checks on the right. The heartbeat age ticks every second and follows the
 * console's poll, so it is the scheduler's real last run, never a timer.
 */
export function StatusCard({ status, heartbeatAt, version }: { status: PlatformStatus; heartbeatAt: string | null; version: string }) {
  const { live } = usePlatform();
  const now = useNow(1000);
  const hb = live?.heartbeatAt ?? heartbeatAt;
  const checks = status.checks.map((c) => (c.key === "scheduler" ? { ...c, value: agoText(hb, now) } : c));
  return (
    <section className="pc-card pc-status" aria-labelledby="pc-status-h">
      <div className={`pc-status-l ${status.level}`}>
        <div className="pc-hl">
          <span className="pc-hdot" aria-hidden="true" />
          <div>
            <h2 id="pc-status-h">{status.headline}</h2>
            <p>{status.detail}</p>
          </div>
        </div>
        <svg className="pc-hb" viewBox="0 0 520 56" preserveAspectRatio="none" aria-hidden="true">
          <path className="base" d="M0 28H120l10-20 12 40 10-20H260l10-20 12 40 10-20H400l10-20 12 40 10-20H520" fill="none" strokeWidth="2" />
          <path className="run" pathLength={100} d="M0 28H120l10-20 12 40 10-20H260l10-20 12 40 10-20H400l10-20 12 40 10-20H520" fill="none" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
        <div className="pc-hmeta">
          <span>Scheduler heartbeat<b>{agoText(hb, now)}</b></span>
          <span>Manager<b>{version}</b></span>
        </div>
      </div>
      <div className="pc-checks">
        {checks.map((c) => (
          <Link key={c.key} href={c.href} className={`pc-check ${c.state}`}>
            <span className={`pc-mark ${c.state === "ok" ? "" : c.state}`} aria-hidden="true">{MARK[c.state]}</span>
            <span>{c.label}<span className="pc-sr">: {c.state === "ok" ? "fine" : c.state === "bad" ? "failing" : "needs attention"}</span></span>
            <span className="pc-cv">{c.value}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}

/** Sign-ins per hour over the last 24 hours, from the audit trail (platform_sign_ins_hourly). */
export function SessionsCard({ hours }: { hours: { hour: string; n: number }[] | null }) {
  const tz = useTimezone();
  const total = hours?.reduce((a, h) => a + h.n, 0) ?? 0;
  const max = Math.max(1, ...(hours ?? []).map((h) => h.n));
  return (
    <section className="pc-card" aria-labelledby="pc-sessions-h">
      <CardHead id="pc-sessions-h" icon="chart" tone="blue" title="Sessions" description="Console and portal sign-ins across every tenant, per hour, last 24 hours."
        right={hours ? <span className="pc-chart-total"><b>{total}</b><span>in 24h</span></span> : null} />
      {!hours ? (
        <div className="pc-error" role="alert">The hourly series could not be read. The other numbers on this page are current.</div>
      ) : (
        <>
          <div className="pc-chart" role="img" aria-label={`${total} sign-ins in the last 24 hours; busiest hour ${Math.max(0, ...hours.map((h) => h.n))}.`} style={{ marginTop: 22 }}>
            {hours.map((h, i) => (
              <div key={h.hour} className="pc-bar" title={`${clock(h.hour, tz)} · ${h.n} sign-in${h.n === 1 ? "" : "s"}`}>
                <span className={h.n === 0 ? "zero" : undefined} style={{ height: `${(h.n / max) * 100}%`, animationDelay: `${i * 25}ms` }} />
              </div>
            ))}
          </div>
          <div className="pc-axis" aria-hidden="true"><span>-24h</span><span>-18h</span><span>-12h</span><span>-6h</span><span>now</span></div>
        </>
      )}
    </section>
  );
}

const SEVERITY: Record<AlertJSON["level"], { tone: "muted" | "warn" | "bad"; label: string }> = { info: { tone: "muted", label: "INFO" }, warn: { tone: "warn", label: "WARNING" }, danger: { tone: "bad", label: "ACTION" } };

export function AlertsCard({ alerts }: { alerts: AlertJSON[] }) {
  const LIMIT = 8;
  const [all, setAll] = useState(false);
  const shown = all ? alerts : alerts.slice(0, LIMIT);
  return (
    <section className="pc-card" id="alerts" aria-labelledby="pc-alerts-h" style={{ scrollMarginTop: 80 }}>
      <CardHead id="pc-alerts-h" icon="bell" tone="amber" title="Alerts" description={<>Suspensions, offline connectors, provisioning and background-job problems.<br /><span className="pc-mono" style={{ fontSize: 11 }}>{alerts.length} open</span></>} />
      {alerts.length === 0 ? <Empty title="Nothing needs attention." text="Alerts appear here when a connector goes offline, a namespace or certificate has a problem, or a job misses its window." /> : (
        <div className="pc-rows">
          {shown.map((a, i) => (
            <div key={`${a.kind}-${a.tenant?.id ?? ""}-${i}`} className="pc-alert" style={{ animationDelay: `${Math.min(i, 12) * 40}ms` }}>
              <div className="pc-alert-top">
                <Tag tone={SEVERITY[a.level].tone}>{SEVERITY[a.level].label}</Tag>
                {a.tenant ? <TenantLink tenant={a.tenant} /> : <span className="pc-muted" style={{ fontSize: 13.5, fontWeight: 600 }}>Platform</span>}
              </div>
              <p>{a.href && !a.tenant ? <Link href={a.href} className="pc-link" style={{ fontWeight: 400, color: "inherit" }}>{a.text}</Link> : a.text}</p>
            </div>
          ))}
        </div>
      )}
      <div style={{ padding: "4px 22px 20px", display: "flex", gap: 8, flexWrap: "wrap" }}>
        {alerts.length > LIMIT ? <button type="button" className="pc-btn sm" onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show all ${alerts.length}`}</button> : null}
        <Link href="/platform/jobs" className="pc-btn sm">Jobs &amp; provisioning <PfIcon name="arrow" size={13} /></Link>
      </div>
    </section>
  );
}

/** The feed icon for an admin action (README §4: key, shield, video, gear, server). */
export function feedIcon(action: string): { icon: PfIconName; tone: string } {
  if (action.startsWith("auth.")) return { icon: "key", tone: "key" };
  if (action.startsWith("recording.")) return { icon: "video", tone: "video" };
  if (/^(grant|session|access|request|moderation)\./.test(action)) return { icon: "shield", tone: "shield" };
  if (/^(platform|cron|job|settings|policy)\./.test(action)) return { icon: "gear", tone: "gear" };
  return { icon: "server", tone: "server" };
}

/**
 * Keeps a feed in step with the console's poll. Rows that were not there before
 * are marked new (they drop in with a fading tint); the screen reader hears at
 * most one announcement per poll.
 */
function useFeed(initial: ActivityRow[], incoming: ActivityRow[] | undefined, limit: number) {
  const [rows, setRows] = useState(initial);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [said, setSaid] = useState("");
  const known = useRef(new Set(initial.map((r) => r.id)));
  useEffect(() => {
    if (!incoming) return;
    const added = incoming.filter((r) => !known.current.has(r.id));
    incoming.forEach((r) => known.current.add(r.id));
    setRows(incoming.slice(0, limit));
    if (added.length) {
      setFresh(new Set(added.map((r) => r.id)));
      setSaid(added.length === 1 ? `New: ${added[0].summary || added[0].actor}` : `${added.length} new events`);
    }
  }, [incoming, limit]);
  return { rows, fresh, said };
}

export function FeedCards({ admin, access }: { admin: ActivityRow[]; access: ActivityRow[] }) {
  const { live } = usePlatform();
  const tz = useTimezone();
  const a = useFeed(admin, live?.admin, 7);
  const x = useFeed(access, live?.access, 5);
  return (
    <div className="pc-grid">
      <section className="pc-card" aria-labelledby="pc-admin-h">
        <CardHead id="pc-admin-h" icon="activity" tone="cyan" title="Admin activity" description="Latest admin actions across the platform and every tenant."
          right={<><Tag tone="ok" live>LIVE</Tag><Link href="/platform/activity" className="pc-btn sm">All activity</Link></>} />
        <div className="pc-sr" aria-live="polite">{a.said}</div>
        {a.rows.length === 0 ? <Empty title="No admin actions yet." text="Sign-ins and changes in any tenant appear here as they happen." /> : (
          <div className="pc-rows">
            {a.rows.map((e) => {
              const ic = feedIcon(e.code);
              return (
                <div key={e.id} className={`pc-feed-row${a.fresh.has(e.id) ? " new" : ""}`}>
                  <span className={`pc-feed-ic ${ic.tone}`} aria-hidden="true"><PfIcon name={ic.icon} /></span>
                  <div className="pc-feed-main">
                    <div className="pc-feed-t">{e.summary}</div>
                    <div className="pc-feed-m">
                      {e.platform ? <span className="pc-link mono" style={{ cursor: "default" }}>Platform</span> : <TenantLink tenant={{ slug: e.slug, name: e.tenantName }} className="mono" />}
                      <span>{e.actor} · {e.code}</span>
                    </div>
                  </div>
                  <span className="pc-feed-side"><time dateTime={e.at} title={e.at}>{clock(e.at, tz)}</time></span>
                </div>
              );
            })}
          </div>
        )}
      </section>
      <section className="pc-card" aria-labelledby="pc-access-h">
        <CardHead id="pc-access-h" icon="key" tone="violet" title="Access decisions" description="Latest vendor access decisions across all tenants."
          right={<Link href="/platform/activity?kind=access" className="pc-btn sm">All decisions</Link>} />
        <div className="pc-sr" aria-live="polite">{x.said}</div>
        {x.rows.length === 0 ? <Empty title="No access decisions yet." text="Every allow and deny at a resource appears here." /> : (
          <div className="pc-rows">
            {x.rows.map((e) => (
              <div key={e.id} className={`pc-feed-row${x.fresh.has(e.id) ? " new" : ""}`}>
                <span className={`pc-feed-ic ${e.code === "ALLOW" ? "allow" : "deny"}`} aria-hidden="true"><PfIcon name="key" /></span>
                <div className="pc-feed-main">
                  <div className="pc-feed-t">{e.actor}</div>
                  <div className="pc-feed-m">
                    <TenantLink tenant={{ slug: e.slug, name: e.tenantName }} className="mono" />
                    {e.summary ? <span>{e.summary}</span> : null}
                  </div>
                </div>
                <span className="pc-feed-side"><Tag tone={e.code === "ALLOW" ? "ok" : "bad"}>{e.code}</Tag><time dateTime={e.at} title={e.at}>{clock(e.at, tz)}</time></span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
