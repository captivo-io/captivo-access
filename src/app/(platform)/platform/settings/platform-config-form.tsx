"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import { TimezoneSelect } from "@/app/(app)/_shell/timezone-select";
import { TimezoneHint } from "@/app/(app)/_shell/effective-timezone";
import { useTimezone } from "@/app/(app)/_shell/timezone-context";
import { formatDatetimeLocal, parseDatetimeLocal } from "@/lib/time/datetime-local";
import { CardHead, Tag } from "../../_shell/ui";
import { errorText, pfFetch, usePlatform } from "../../_shell/client";

type Defaults = { recordingMode: string; keystrokeLoggingMode: string; auditRetentionDays: string; recordingRetentionDays: string; maxGrantDays: string; requireRequestJustification: boolean | null; displayTimezone: string };
type Initial = { announcementText: string; announcementLevel: string; announcementUntil: string; opsEmail: string; smtpFallback: boolean; signupEnabled: boolean; defaults: Defaults };

// The real option lists: the policy's modes (lib/platform/config.ts POLICY_MODES,
// the same three the tenant Policy page offers) and the announcement levels the
// banner renders (info, warn, danger).
const LEVELS: [string, string][] = [["info", "Info"], ["warn", "Warning"], ["danger", "Critical"]];
const MODES: [string, string][] = [["", "Product default (per resource)"], ["off", "Off"], ["per_resource", "Per resource"], ["required", "Required"]];
const JUSTIFICATION: [string, string][] = [["", "Product default (required)"], ["1", "Required"], ["0", "Optional"]];

function Seg({ value, options, onChange, label }: { value: string; options: [string, string][]; onChange: (v: string) => void; label: string }) {
  return (
    <div className="pc-seg" role="radiogroup" aria-label={label}>
      {options.map(([v, l]) => (
        <button key={v || "default"} type="button" role="radio" aria-checked={value === v} className="pc-seg-opt" onClick={() => onChange(v)}>{l}</button>
      ))}
    </div>
  );
}

function Switch({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint: React.ReactNode }) {
  const id = useId();
  return (
    <div className="pc-switch-row">
      <div><b id={id}>{label}</b><span>{hint}</span></div>
      <button type="button" role="switch" aria-checked={checked} aria-labelledby={id} className="pc-switch" onClick={() => onChange(!checked)} />
    </div>
  );
}

const days = (v: string, min: number) => v.trim() === "" || (/^\d+$/.test(v.trim()) && Number(v) >= min);

/**
 * Platform settings (README §5.8): a live preview of the announcement, the real
 * option lists for new tenant defaults, and an "Unsaved changes" bar that any
 * change raises. Leaving with unsaved changes asks first.
 */
export function PlatformConfigForm({ initial, platformSmtp, signupUrl }: { initial: Initial; platformSmtp: { enabled: boolean; host: string } | null; signupUrl: string | null }) {
  const router = useRouter();
  const tz = useTimezone();
  const { toast } = usePlatform();
  const ids = { msg: useId(), until: useId(), audit: useId(), rec: useId(), grant: useId(), tz: useId(), ops: useId() };
  // `announcementUntil` arrives as an ISO instant and is edited as a wall time in
  // the display zone (or the browser's when none is set) -- the zone the hint
  // names. Converted after mount: the server does not know the browser's zone.
  const [saved, setSaved] = useState<Initial>({ ...initial, announcementUntil: "" });
  const [s, setS] = useState<Initial>({ ...initial, announcementUntil: "" });
  useEffect(() => {
    const until = initial.announcementUntil ? formatDatetimeLocal(new Date(initial.announcementUntil), tz) : "";
    setS((p) => ({ ...p, announcementUntil: until }));
    setSaved((p) => ({ ...p, announcementUntil: until }));
  }, [initial.announcementUntil, tz]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (patch: Partial<Initial>) => setS((p) => ({ ...p, ...patch }));
  const setD = (patch: Partial<Defaults>) => setS((p) => ({ ...p, defaults: { ...p.defaults, ...patch } }));
  const dirty = JSON.stringify(s) !== JSON.stringify(saved);

  // Warn before leaving with unsaved changes: a reload or a closed tab
  // (beforeunload), and a click on any link inside the console.
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.hasAttribute("download") || e.defaultPrevented) return;
      if (!window.confirm("You have unsaved changes in Platform settings. Leave without saving?")) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => { window.removeEventListener("beforeunload", onUnload); document.removeEventListener("click", onClick, true); };
  }, [dirty]);

  const invalid = !days(s.defaults.auditRetentionDays, 1) ? "Audit retention must be a whole number of days, at least 1."
    : !days(s.defaults.recordingRetentionDays, 1) ? "Recording retention must be a whole number of days, at least 1, or empty."
    : !days(s.defaults.maxGrantDays, 0) ? "Maximum grant duration must be a whole number of days, or empty."
    : s.opsEmail.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.opsEmail.trim()) ? "The ops e-mail is not a valid address."
    : null;

  async function save() {
    if (invalid) { setErr(invalid); return; }
    setBusy(true); setErr(null);
    try {
      const until = s.announcementUntil ? parseDatetimeLocal(s.announcementUntil, tz) : null;
      if (s.announcementUntil && !until) { setErr("“Show until” is not a valid date and time."); return; }
      const r = await pfFetch("/api/platform/config", { method: "POST", body: { ...s, announcementUntil: until ? until.toISOString() : "" } });
      if (!r.ok) { setErr(r.body.error === "invalid_email" ? "The ops e-mail is not a valid address." : errorText(r.body.error, r.status)); return; }
      setSaved(s);
      toast("Settings saved");
      router.refresh();
    } finally { setBusy(false); }
  }

  const level = s.announcementLevel === "warn" || s.announcementLevel === "danger" ? s.announcementLevel : "info";
  const text = s.announcementText.trim();
  return (
    <>
      <section className="pc-card" aria-labelledby="pc-ann-h">
        <CardHead id="pc-ann-h" icon="bell" tone="amber" title="Announcement" description="A banner shown at the top of every tenant console and vendor portal. Leave the text empty to show nothing." right={text ? <Tag tone="ok">Will show</Tag> : null} />
        <div className="pc-card-body pc-form">
          <div className="pc-field">
            <label htmlFor={ids.msg}>Message</label>
            <input id={ids.msg} className="pc-input" maxLength={300} placeholder="e.g. Maintenance window Saturday 02:00–03:00 UTC — sessions may drop briefly." value={s.announcementText} onChange={(e) => set({ announcementText: e.target.value })} />
          </div>
          <div className="pc-form-row">
            <div className="pc-field"><span className="pc-label">Severity</span><Seg label="Severity" value={level} options={LEVELS} onChange={(v) => set({ announcementLevel: v })} /></div>
            <div className="pc-field">
              <label htmlFor={ids.until}>Show until</label>
              <input id={ids.until} className="pc-input" type="datetime-local" value={s.announcementUntil} onChange={(e) => set({ announcementUntil: e.target.value })} />
              <span className="pc-hint">Optional. The banner disappears automatically after this time.<TimezoneHint /></span>
            </div>
          </div>
          <div className="pc-field">
            <span className="pc-label pc-mono" style={{ fontSize: 10.5, fontWeight: 400, letterSpacing: ".1em", color: "var(--muted)" }}>PREVIEW</span>
            <div className={`pc-banner ${text ? level : "info empty"}`} role="status">
              <span className="pc-bic" aria-hidden="true">{level === "info" ? "i" : "!"}</span>
              <span>{text || "Nothing is shown while the message is empty."}</span>
            </div>
          </div>
        </div>
      </section>

      <section className="pc-card" aria-labelledby="pc-def-h">
        <CardHead id="pc-def-h" icon="building" tone="blue" title="New tenant defaults" description="Applied to a tenant’s policy when it is created. Existing tenants are not changed. Empty = the product default." />
        <div className="pc-card-body pc-form">
          <div className="pc-field"><span className="pc-label">Recording mode</span><Seg label="Recording mode" value={s.defaults.recordingMode} options={MODES} onChange={(v) => setD({ recordingMode: v })} /></div>
          <div className="pc-field"><span className="pc-label">Keystroke logging</span><Seg label="Keystroke logging" value={s.defaults.keystrokeLoggingMode} options={MODES} onChange={(v) => setD({ keystrokeLoggingMode: v })} /></div>
          <div className="pc-form-row pc-narrow" style={{ maxWidth: 820 }}>
            <div className="pc-field"><label htmlFor={ids.audit}>Audit retention (days)</label><input id={ids.audit} className="pc-input" inputMode="numeric" placeholder="730" value={s.defaults.auditRetentionDays} aria-invalid={!days(s.defaults.auditRetentionDays, 1)} onChange={(e) => setD({ auditRetentionDays: e.target.value })} /></div>
            <div className="pc-field"><label htmlFor={ids.rec}>Recording retention (days)</label><input id={ids.rec} className="pc-input" inputMode="numeric" placeholder="∞" value={s.defaults.recordingRetentionDays} aria-invalid={!days(s.defaults.recordingRetentionDays, 1)} onChange={(e) => setD({ recordingRetentionDays: e.target.value })} /><span className="pc-hint">Empty keeps recordings until they are erased.</span></div>
            <div className="pc-field"><label htmlFor={ids.grant}>Maximum grant duration (days)</label><input id={ids.grant} className="pc-input" inputMode="numeric" placeholder="∞" value={s.defaults.maxGrantDays} aria-invalid={!days(s.defaults.maxGrantDays, 0)} onChange={(e) => setD({ maxGrantDays: e.target.value })} /></div>
          </div>
          <div className="pc-field"><span className="pc-label">Access-request justification</span><Seg label="Access-request justification" value={s.defaults.requireRequestJustification === null ? "" : s.defaults.requireRequestJustification ? "1" : "0"} options={JUSTIFICATION} onChange={(v) => setD({ requireRequestJustification: v === "" ? null : v === "1" })} /></div>
          <div className="pc-field pc-narrow"><label htmlFor={ids.tz}>Display time zone</label><div id={ids.tz}><TimezoneSelect value={s.defaults.displayTimezone} onChange={(v) => setD({ displayTimezone: v })} inheritLabel="Each viewer’s browser" /></div></div>
        </div>
      </section>

      <section className="pc-card" aria-labelledby="pc-ops-h">
        <CardHead id="pc-ops-h" icon="gear" tone="green" title="Operations" />
        <div className="pc-card-body pc-form pc-narrow">
          <div className="pc-field">
            <label htmlFor={ids.ops}>Ops e-mail</label>
            <input id={ids.ops} className="pc-input" type="email" placeholder="ops@example.com" value={s.opsEmail} aria-invalid={!!s.opsEmail.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.opsEmail.trim())} onChange={(e) => set({ opsEmail: e.target.value })} />
            <span className="pc-hint">Receives the daily platform-ops digest when there are alerts (stale jobs, provisioning problems, expiring certificates, offline connectors). Sent through the platform tenant’s SMTP.</span>
          </div>
          <Switch label="SMTP fallback for tenants" checked={s.smtpFallback} onChange={(v) => set({ smtpFallback: v })}
            hint={<>Tenants that have not configured their own mail server send invites and notifications through the platform tenant’s SMTP{platformSmtp ? ` (${platformSmtp.host}, ${platformSmtp.enabled ? "enabled" : "disabled"})` : " — not configured yet: set it up under the platform tenant’s Email settings first"}.</>} />
          <Switch label="Self-service signup" checked={s.signupEnabled} onChange={(v) => set({ signupEnabled: v })}
            hint={<>Lets anyone create a free-tier workspace at {signupUrl ? <code className="pc-mono">{signupUrl}</code> : "the platform host"} after verifying their e-mail. Off by default.</>} />
        </div>
      </section>

      <p className="pc-muted pc-small" style={{ margin: 0 }}>Platform tenant mail, SSO and policy live in the <Link href="/admin/email" className="pc-link" style={{ fontWeight: 500 }}>regular admin pages</Link> of the platform host.</p>

      {err ? <div className="pc-error" role="alert" style={{ margin: 0 }}>{err}</div> : null}
      {dirty ? (
        <div className="pc-unsaved" role="region" aria-label="Unsaved changes">
          <span className="pc-udot" aria-hidden="true" />
          <b>Unsaved changes</b>
          <button type="button" onClick={() => { setS(saved); setErr(null); }} disabled={busy}>Discard</button>
          <button type="button" className="primary" onClick={() => void save()} disabled={busy}>{busy ? "Saving…" : "Save settings"}</button>
        </div>
      ) : null}
    </>
  );
}
