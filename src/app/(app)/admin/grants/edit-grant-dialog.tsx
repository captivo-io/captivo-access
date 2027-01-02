"use client";

import { useState } from "react";
import { useTimezone } from "@/app/(app)/_shell/timezone-context";
import { TimezoneHint } from "@/app/(app)/_shell/effective-timezone";
import { ScheduleZoneSelect, useScheduleZone } from "@/app/(app)/_shell/schedule-zone";
import { formatDatetimeLocal, parseDatetimeLocal } from "@/lib/time/datetime-local";
import { CheckoutField } from "./checkout-field";
import type { Schedule } from "@/lib/access/schedule";

const DAYS = [
  { i: 1, l: "Mon" }, { i: 2, l: "Tue" }, { i: 3, l: "Wed" }, { i: 4, l: "Thu" },
  { i: 5, l: "Fri" }, { i: 6, l: "Sat" }, { i: 0, l: "Sun" },
];

// ISO → value for <input type="datetime-local"> in the display timezone (or the
// browser's when none is configured) — the same zone the grant list shows.
function toLocalInput(iso: string | null, tz: string | null): string {
  if (!iso) return "";
  return formatDatetimeLocal(new Date(iso), tz);
}

function saveError(code: string | undefined): string {
  switch (code) {
    case "ends_at_in_past": return "The end date must be in the future.";
    case "ends_at_before_start": return "The end date must be after the start date.";
    case "invalid_ends_at": return "Enter a valid end date.";
    case "grant_requires_end": return "Policy requires an end date — permanent grants aren't allowed here.";
    case "grant_exceeds_max": return "This grant is longer than the maximum duration allowed by policy.";
    case "note_too_long": return "The note is too long (max 500 characters).";
    case "already_started": return "This grant has already started, so its start can't move.";
    case "starts_at_in_past": return "The start must be in the future.";
    case "invalid_starts_at": return "Enter a valid start date.";
    case "invalid_schedule": return "Pick at least one day, and an end time after the start.";
    case "invalid_note": return "The note must be text.";
    case "two_approvals": return "This resource needs two approvals, so access can only be made shorter here. For more, give a new grant: a second person approves it.";
    case "not_active": return "This grant is no longer active and can't be edited.";
    case "invalid_checkout_minutes": return "Pick one of the check-out lengths.";
    case "nothing_to_update": return "Nothing to save.";
    case "forbidden": return "Admin privileges are required.";
    default: return "Couldn't save, please try again.";
  }
}

/** The end date, note and password access of a grant: what an edit can change. `checkout` is null for a resource without check-out. */
export function EditGrantBody({ id, startsAt, schedule, endsAt, note, checkout, onDone, onClose }: {
  id: string; startsAt?: string | null; schedule?: Schedule | null; endsAt: string | null; note: string | null; checkout?: { on: boolean; minutes: number | null; name: string } | null; onDone: () => void; onClose: () => void;
}) {
  const tz = useTimezone();
  // Mounted only on the client (inside the open dialog), so the browser-zone
  // fallback never runs during SSR.
  const [endsAtLocal, setEndsAtLocal] = useState(() => toLocalInput(endsAt, tz));
  // The start can be moved only while it is still ahead; a started grant shows it as plain text.
  const notStarted = !!startsAt && new Date(startsAt).getTime() > Date.now();
  const [startsAtLocal, setStartsAtLocal] = useState(() => (notStarted ? toLocalInput(startsAt ?? null, tz) : ""));
  const [recurring, setRecurring] = useState(!!schedule);
  const [days, setDays] = useState<number[]>(schedule?.days ?? [1, 2, 3, 4, 5]);
  const [from, setFrom] = useState(schedule?.start ?? "09:00");
  const [until, setUntil] = useState(schedule?.end ?? "18:00");
  const [schedZone, setSchedZone] = useScheduleZone(schedule?.timezone);
  const [noteValue, setNoteValue] = useState(note ?? "");
  const [pwd, setPwd] = useState(checkout?.on ?? false);
  const [pwdMinutes, setPwdMinutes] = useState(checkout?.minutes != null ? String(checkout.minutes) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    const payload: { startsAt?: string; endsAt?: string; schedule?: Schedule | null; note: string; passwordCheckout?: boolean; checkoutMinutes?: number | null } = { note: noteValue };
    // The zone is kept from the grant (its hours were set in it) unless changed; a new window uses the organisation's zone.
    if (recurring) payload.schedule = { timezone: schedZone, days, start: from, end: until };
    else if (schedule) payload.schedule = null;
    if (notStarted && startsAtLocal) {
      const sd = parseDatetimeLocal(startsAtLocal, tz);
      if (!sd) { setError("Enter a valid start date."); return; }
      if (sd.toISOString() !== new Date(startsAt as string).toISOString()) payload.startsAt = sd.toISOString();
    }
    if (checkout) { payload.passwordCheckout = pwd; payload.checkoutMinutes = pwd && pwdMinutes ? Number(pwdMinutes) : null; }
    if (endsAtLocal) {
      const d = parseDatetimeLocal(endsAtLocal, tz);
      if (!d) { setError("Enter a valid end date."); return; }
      payload.endsAt = d.toISOString();
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/admin/grants/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok || !result?.ok) { setError(saveError(result?.error)); return; }
      onDone();
    } catch {
      setError("Couldn't save, please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="rq" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      {notStarted && (
        <label className="rq-sec">
          <span className="rq-label"><span>Start<TimezoneHint /></span></span>
          <input className="input" type="datetime-local" value={startsAtLocal} onChange={(e) => setStartsAtLocal(e.target.value)} />
        </label>
      )}
      <label className="rq-sec">
        <span className="rq-label"><span>End date<TimezoneHint /></span>{!endsAt && <span className="mono t-muted">now permanent</span>}</span>
        <input className="input" type="datetime-local" value={endsAtLocal} onChange={(e) => setEndsAtLocal(e.target.value)} />
      </label>
      <label className="rq-sec">
        <span className="rq-label"><span>Note</span></span>
        <input className="input" type="text" value={noteValue} maxLength={500} onChange={(e) => setNoteValue(e.target.value)} />
      </label>
      <div className="rq-sec gd-rec">
        <div className="rq-row">
          <span className="rq-label-plain">Recurring hours<span className="cell-sub">Only on these days and times</span></span>
          <button type="button" role="switch" aria-checked={recurring} aria-label="Recurring hours" className={recurring ? "toggle on" : "toggle"} onClick={() => setRecurring((v) => !v)}>
            <span />
          </button>
        </div>
        {recurring && (
          <div className="rq-rec">
            <div className="rq-days" role="group" aria-label="Days">
              {DAYS.map((d) => (
                <button key={d.i} type="button" aria-pressed={days.includes(d.i)} className={days.includes(d.i) ? "day on" : "day"}
                  onClick={() => setDays((v) => (v.includes(d.i) ? v.filter((x) => x !== d.i) : [...v, d.i]))}>
                  {d.l}
                </button>
              ))}
            </div>
            <div className="rq-times">
              <input className="input" type="time" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
              <span className="t-muted">–</span>
              <input className="input" type="time" value={until} onChange={(e) => setUntil(e.target.value)} aria-label="Until" />
              <ScheduleZoneSelect value={schedZone} onChange={setSchedZone} />
            </div>
          </div>
        )}
      </div>
      {checkout && <CheckoutField on={pwd} minutes={pwdMinutes} onOn={setPwd} onMinutes={setPwdMinutes} names={[checkout.name]} />}
      <p className="rq-hint">To change the person or the resource, revoke this grant and give a new one.</p>
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="rq-foot">
        <span className="rq-status" />
        <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
      </div>
    </form>
  );
}
