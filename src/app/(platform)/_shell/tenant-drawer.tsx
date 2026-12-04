"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TenantSummary } from "@/lib/platform/tenant-summary";
import { useTimezone } from "@/app/(app)/_shell/timezone-context";
import { Monogram, PfIcon, PLAN_TONE, StatusTag, Tag } from "./ui";
import { agoText, clock, errorText, isoDate, pfFetch, useFocusTrap, usePlatform } from "./client";
import { useConfirmAction } from "./confirm";

const PLAN_NAMES: Record<string, string> = { free: "Free", pro: "Pro", enterprise: "Enterprise" };

/**
 * The tenant drawer (README §5.3): opens over any page from the table, the
 * sidebar, the jump box or a tenant link, and is named in the URL (?drawer=slug)
 * so it can be shared and survives a reload. Every action asks the server, which
 * authorises it as a platform operator, checks the origin and records it in the
 * platform audit log; Suspend and Delete are confirmed first.
 */
export function TenantDrawer({ idOrSlug, onClose }: { idOrSlug: string; onClose: () => void }) {
  const { tenants, toast, refresh } = usePlatform();
  const tz = useTimezone();
  const ref = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<TenantSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const { confirm, dialog } = useConfirmAction();
  const lite = tenants.find((t) => t.slug === idOrSlug || t.id === idOrSlug) ?? null;
  // Known to the shell by id; a tenant created a moment ago may not be in its
  // list yet, and the summary route also answers to a slug.
  const id = lite?.id ?? idOrSlug;
  const [missing, setMissing] = useState(false);
  useFocusTrap(ref, true, onClose);

  const load = useCallback(async () => {
    setError(null);
    setMissing(false);
    const r = await pfFetch<TenantSummary>(`/api/platform/tenants/${encodeURIComponent(id)}/summary`);
    if (r.ok) setData(r.body);
    else if (r.status === 404 && r.body.error === "not_found") setMissing(true);
    else setError(errorText(r.body.error, r.status));
  }, [id]);
  useEffect(() => { setData(null); void load(); }, [load]);

  async function act(key: string, path: string, body: unknown, done: string) {
    if (!data) return;
    setBusy(key);
    const r = await pfFetch(`/api/platform/tenants/${data.id}/${path}`, { method: "POST", body });
    setBusy(null);
    if (!r.ok) { toast(errorText(r.body.error, r.status), "bad"); return; }
    toast(done);
    refresh();
    await load();
  }

  async function changePlan(plan: string) {
    if (!data || plan === data.plan) return;
    if (!(await confirm({ title: `Move to ${PLAN_NAMES[plan]}`, message: `Move ${data.name} from ${PLAN_NAMES[data.plan] ?? data.plan} to ${PLAN_NAMES[plan]}? Its plan limits change at once.`, confirmLabel: `Move to ${PLAN_NAMES[plan]}`, danger: false }))) return;
    await act("plan", "plan", { plan }, "Plan changed");
  }
  async function suspend() {
    if (!data) return;
    if (!(await confirm({ title: "Suspend tenant", message: `Suspend ${data.name}? Its users cannot sign in and every open session is closed now. Nothing is deleted; you can resume it at any time.`, confirmLabel: "Suspend" }))) return;
    await act("status", "status", { status: "SUSPENDED", confirm: true }, "Tenant suspended");
  }
  async function del() {
    if (!data) return;
    if (!(await confirm({ title: "Delete tenant", message: `Delete ${data.name}? Its console and apps stop at once and every session ends. The data is kept for 30 days so it can be restored, then purged for good.`, confirmLabel: "Delete tenant", typeToConfirm: data.slug }))) return;
    await act("delete", "delete", { confirmSlug: data.slug }, "Tenant deleted");
  }

  const name = data?.name ?? lite?.name ?? idOrSlug;
  const s = data?.stats;
  const h = data?.health;
  const now = Date.now();
  const connectorsOk = !s || s.connectors === 0 || s.connectorsOnline === s.connectors;
  const jobsOk = data ? !!data.jobs.siteHealth && now - new Date(data.jobs.siteHealth).getTime() < 20 * 60_000 : true;
  const dailyLast = data?.jobs.daily.map((d) => d.ranAt).filter((x): x is string => !!x).sort()[0] ?? null;

  return (
    <>
      <div className="pc-scrim" onClick={onClose} aria-hidden="true" />
      <div className="pc-drawer" ref={ref} role="dialog" aria-modal="true" aria-labelledby="pc-drawer-title" tabIndex={-1}>
        <div className="pc-dhead">
          <Monogram name={name} large />
          <div style={{ minWidth: 0 }}>
            <h2 id="pc-drawer-title">{name}</h2>
            <div className="pc-dmeta">
              {data ? (<>
                <Tag tone={PLAN_TONE[data.plan] ?? "muted"}>{data.plan}</Tag>
                <StatusTag status={data.status} deleted={!!data.deletedAt} />
                <span>created {isoDate(data.createdAt, tz)}</span>
              </>) : <span className="pc-skel" style={{ width: 180, height: 18 }} />}
            </div>
          </div>
          <button type="button" className="pc-x" onClick={onClose} aria-label="Close" data-autofocus><PfIcon name="x" /></button>
        </div>

        <div className="pc-dbody" aria-busy={!data && !error && !missing}>
          {missing ? <div className="pc-note muted" role="status">No tenant with that address. It may have been purged.</div> : null}
          {error ? (
            <div className="pc-note bad" role="alert">
              {error} <button type="button" className="pc-link" onClick={() => void load()}>Retry</button>
            </div>
          ) : null}
          {!missing && !data && !error ? (
            <>
              <div className="pc-skel" style={{ height: 46 }} />
              <div className="pc-skel" style={{ height: 66 }} />
              <div className="pc-skel" style={{ height: 170 }} />
              <div className="pc-skel" style={{ height: 150 }} />
            </>
          ) : null}
          {data ? (
            <>
              {data.deletedAt ? (
                <div className="pc-note muted" role="status">Deleted. Its data is purged in {data.purgeInDays} day{data.purgeInDays === 1 ? "" : "s"}; until then it can be restored.</div>
              ) : data.status !== "ACTIVE" ? (
                <div className="pc-note warn" role="status">Suspended. Its users cannot sign in and open sessions were closed.</div>
              ) : null}

              {data.consoleUrl ? (
                <div className="pc-url">
                  <code>{data.consoleUrl}</code>
                  <button type="button" className="pc-btn sm" onClick={() => { void navigator.clipboard?.writeText(data.consoleUrl!).then(() => toast("Copied"), () => toast("Copy failed", "bad")); }}>Copy</button>
                  {!data.deletedAt ? <a className="pc-btn sm primary" href={data.consoleUrl} target="_blank" rel="noopener noreferrer">Open console <PfIcon name="ext" size={13} /></a> : null}
                </div>
              ) : null}

              <div className="pc-dstats">
                <div><span>Users</span><b>{s?.users ?? 0}</b></div>
                <div><span>Resources</span><b>{s?.sites ?? 0}</b></div>
                <div><span>Connectors</span><b>{s && s.connectors ? `${s.connectorsOnline}/${s.connectors}` : "—"}</b></div>
                <div><span>Sessions 24h</span><b>{s?.sessions24h ?? 0}</b></div>
              </div>

              <section className="pc-dsec" aria-labelledby="pc-dh-health">
                <h3 id="pc-dh-health">Health</h3>
                {h ? (<>
                  <HRow ok={h.dns === "ok"} label="DNS namespace" value={`${h.host} → ${h.addresses.join(", ") || "no A record"}`} />
                  <HRow ok={h.cert === "ok"} label="TLS certificate" value={h.certExpiresAt ? `expires ${isoDate(h.certExpiresAt, tz)} · ${h.certDaysLeft} days` : h.cert === "mismatch" ? "does not cover the namespace" : "not served"} />
                </>) : <HRow ok label="DNS and TLS" value={data.deletedAt || data.status !== "ACTIVE" ? "not probed while it is not active" : "not probed yet"} muted />}
                <HRow ok={connectorsOk} label="Connectors" value={s && s.connectors ? `${s.connectorsOnline} of ${s.connectors} online${data.offline.length ? ` · offline: ${data.offline.map((c) => `${c.name}${c.lastSeenAt ? ` (${agoText(c.lastSeenAt, now)})` : ""}`).join(", ")}` : ""}` : "none yet"} />
                <HRow ok={jobsOk || !!data.deletedAt || data.status !== "ACTIVE"} label="Background jobs" value={`site-health ${agoText(data.jobs.siteHealth, now)} · daily jobs ${agoText(dailyLast, now)}`} />
              </section>

              <section className="pc-dsec" aria-labelledby="pc-dh-recent">
                <h3 id="pc-dh-recent">Recent activity</h3>
                {data.recent.length === 0 ? <p className="pc-muted" style={{ margin: "8px 0", fontSize: 13.5 }}>No activity recorded.</p> : data.recent.map((e) => (
                  <div key={e.id} className="pc-hrow">
                    <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{e.summary}</span>
                    <span className="pc-hv time" title={e.at}>{clock(e.at, tz)}</span>
                  </div>
                ))}
              </section>

              <section className="pc-dsec" aria-labelledby="pc-dh-actions">
                <h3 id="pc-dh-actions">Actions</h3>
                {data.deletedAt ? (
                  <div className="pc-arow">
                    <div><b>Restore tenant</b><span>Brings the tenant back with its users, resources and recordings.</span></div>
                    <button type="button" className="pc-btn sm primary" disabled={!!busy} onClick={() => void act("restore", "restore", {}, "Tenant restored")}>{busy === "restore" ? "Restoring…" : "Restore"}</button>
                  </div>
                ) : (<>
                  <div className="pc-arow">
                    <div><b>Plan</b><span>On the {PLAN_NAMES[data.plan] ?? data.plan} plan.</span></div>
                    <div className="pc-seg" role="radiogroup" aria-label="Plan" style={{ flex: "none" }}>
                      {Object.keys(PLAN_NAMES).map((p) => (
                        <button key={p} type="button" role="radio" aria-checked={data.plan === p} className="pc-seg-opt" disabled={!!busy} onClick={() => void changePlan(p)}>{PLAN_NAMES[p]}</button>
                      ))}
                    </div>
                  </div>
                  {data.status === "ACTIVE" ? (
                    <div className="pc-arow">
                      <div><b>Suspend tenant</b><span>Blocks sign-in and closes open sessions. Nothing is deleted.</span></div>
                      <button type="button" className="pc-btn sm" disabled={!!busy} onClick={() => void suspend()}>{busy === "status" ? "Suspending…" : "Suspend"}</button>
                    </div>
                  ) : (
                    <div className="pc-arow">
                      <div><b>Resume tenant</b><span>Users can sign in again.</span></div>
                      <button type="button" className="pc-btn sm primary" disabled={!!busy} onClick={() => void act("status", "status", { status: "ACTIVE" }, "Tenant resumed")}>{busy === "status" ? "Resuming…" : "Resume"}</button>
                    </div>
                  )}
                  <div className="pc-arow">
                    <div><b>Delete tenant</b><span>Marks the tenant deleted. Its data is purged after 30 days.</span></div>
                    <button type="button" className="pc-btn sm danger" disabled={!!busy} onClick={() => void del()}>{busy === "delete" ? "Deleting…" : "Delete"}</button>
                  </div>
                </>)}
                <div className="pc-arow">
                  <div><b>Full details</b><span>Users, resources, connectors, audit, limits, support access and export.</span></div>
                  <Link className="pc-btn sm" href={`/platform/tenants/${data.id}`}>Open <PfIcon name="arrow" size={13} /></Link>
                </div>
              </section>
            </>
          ) : null}
        </div>
      </div>
      {dialog}
    </>
  );
}

function HRow({ ok, label, value, muted }: { ok: boolean; label: string; value: string; muted?: boolean }) {
  return (
    <div className="pc-hrow">
      <span className={`pc-mark${muted ? "" : ok ? "" : " warn"}`} style={muted ? { background: "rgba(var(--ink-rgb),.25)" } : undefined} aria-hidden="true">{ok ? "✓" : "!"}</span>
      <span>{label}<span className="pc-sr">: {ok ? "fine" : "needs attention"}</span></span>
      <span className="pc-hv">{value}</span>
    </div>
  );
}
