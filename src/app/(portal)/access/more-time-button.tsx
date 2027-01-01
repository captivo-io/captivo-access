"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/app/(app)/_shell/modal";
import { LocalTime } from "@/app/(app)/_shell/local-time";
import { useTimezone } from "@/app/(app)/_shell/timezone-context";
import { parseDatetimeLocal } from "@/lib/time/datetime-local";

/** What a resource's ticket rule means for a request (lib/ticketing/rules.ts). */
export type MoreTime = { endsAt: string; recurring: boolean; ticket: "off" | "required" | "itsm"; system: string; kind: string; checked: boolean; requireJustification: boolean };

const PRESETS = [
  { key: "1d", label: "1 more day", hours: 24 },
  { key: "1w", label: "1 more week", hours: 168 },
  { key: "30d", label: "30 more days", hours: 720 },
  { key: "custom", label: "Until a date", hours: 0 },
] as const;
type Preset = (typeof PRESETS)[number]["key"];
const MIN_JUSTIFICATION = 10;

/** "Ask for more time" on access that ends within a week (lib/access/extend.ts). */
export function MoreTimeButton({ grantId, siteId, siteName, more }: { grantId: string; siteId: string; siteName: string; more: MoreTime }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="ma-more" onClick={() => setOpen(true)}>Ask for more time</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Ask for more time" subtitle={`${siteName}. Your request goes to this workspace's approvers.`} size="sm">
        {open && <MoreTimeForm grantId={grantId} siteId={siteId} more={more} onClose={() => setOpen(false)} />}
      </Modal>
    </>
  );
}

function MoreTimeForm({ grantId, siteId, more, onClose }: { grantId: string; siteId: string; more: MoreTime; onClose: () => void }) {
  const router = useRouter();
  const tz = useTimezone();
  const [preset, setPreset] = useState<Preset>("1w");
  const [until, setUntil] = useState("");
  const [ticket, setTicket] = useState("");
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const end = new Date(more.endsAt).getTime();
  const hours = PRESETS.find((p) => p.key === preset)!.hours;
  const newEnd = preset === "custom" ? (until ? parseDatetimeLocal(until, tz) : null) : new Date(end + hours * 3_600_000);
  const endOk = !!newEnd && newEnd.getTime() > end;
  const needsTicket = more.ticket !== "off";
  const missing = [!endOk && (newEnd ? "a date after the current end" : "date"), needsTicket && !ticket.trim() && "ticket", more.requireJustification && why.trim().length < MIN_JUSTIFICATION && "justification"].filter(Boolean) as string[];

  async function submit() {
    if (missing.length || !newEnd) return;
    setError(null);
    setBusy(true);
    try {
      const res = await fetch("/api/access/requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ siteId, extend: grantId, endsAt: newEnd.toISOString(), note: why.trim(), ticket: needsTicket ? ticket.trim() : undefined }),
      });
      const b = (await res.json().catch(() => ({}))) as { error?: string; message?: string; approved?: boolean };
      if (!res.ok) {
        setError(
          b.error?.startsWith("ticket_") && b.message ? b.message
            : b.error === "grant_exceeds_max" ? "That is longer than this workspace allows."
            : b.error === "cannot_extend" || b.error === "request_pending" ? "More time can't be asked for now: a request is waiting, or this access has changed. Reload the page."
            : "Could not send the request. Check the fields and try again.",
        );
        return;
      }
      onClose();
      router.push(b.approved ? "/requests?sent=1&approved=1" : "/requests?sent=1");
      router.refresh();
    } catch {
      setError("Could not send the request.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="rq" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="rq-sec">
        <div className="rq-label"><span>How much longer</span></div>
        <div className="rq-pills" role="group" aria-label="How much longer">
          {PRESETS.map((p) => (
            <button key={p.key} type="button" className={preset === p.key ? "fpill on" : "fpill"} aria-pressed={preset === p.key} onClick={() => setPreset(p.key)}>{p.label}</button>
          ))}
        </div>
        {preset === "custom" && <input className="input" type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} aria-label="Until" />}
        <p className="rq-hint">
          Your access ends <LocalTime iso={more.endsAt} />.{endOk && <> With more time: <b><LocalTime iso={newEnd.toISOString()} /></b>.</>}
          {more.recurring && " Its recurring hours stay the same."}
        </p>
      </div>
      {needsTicket && (
        <div className="rq-sec">
          <div className="rq-label"><span>Ticket</span><span className="mono t-muted">{more.checked ? `checked in ${more.system}` : "required"}</span></div>
          <input className="input mono" value={ticket} onChange={(e) => setTicket(e.target.value)} placeholder={more.kind === "jira" ? "OPS-123" : "CHG0030001"} aria-label="Ticket number" spellCheck={false} autoComplete="off" />
        </div>
      )}
      <div className="rq-sec">
        <div className="rq-label">
          <span>Justification{more.requireJustification ? "" : " (optional)"}</span>
          {more.requireJustification && <span className={why.trim().length >= MIN_JUSTIFICATION ? "mono t-ok" : "mono t-muted"}>{why.trim().length} / {MIN_JUSTIFICATION}+</span>}
        </div>
        <textarea className="textarea" rows={3} placeholder="What is left to do?" value={why} onChange={(e) => setWhy(e.target.value)} />
      </div>
      <div className="rq-foot">
        <span className={missing.length ? "rq-status t-muted" : "rq-status t-ok"}>{missing.length ? `Missing: ${missing.join(", ")}` : "Ready to send."}</span>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="submit" className="btn primary" disabled={busy || missing.length > 0}>{busy ? "Sending…" : "Send request"}</button>
      </div>
    </form>
  );
}
