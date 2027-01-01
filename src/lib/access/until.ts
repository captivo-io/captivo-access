import { parseDatetimeLocal } from "@/lib/time/datetime-local";
import { classifyGrant, type DecisionReason, type GrantWindow } from "./classify";
import { parseSchedule } from "./schedule";

// When access that holds now is known to end. The data plane asks every minute
// whether a running session may go on; while the manager does not answer it
// goes by this (dataplane/recheck.go).

export interface AccessEnd { at: Date; reason: DecisionReason }

/** Further ahead than this nobody needs to know: the next answer says it again. */
const HORIZON_MS = 48 * 3_600_000;

/** The first moment after `now` at which an allowing grant may stop allowing; null = no end. */
function grantEnd(g: GrantWindow, now: Date): Date | null {
  const ends: number[] = [];
  if (g.endsAt) ends.push(g.endsAt.getTime() + 1); // endsAt itself is still inside
  const s = g.schedule == null ? null : parseSchedule(g.schedule);
  if (s) {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: s.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    const end = parseDatetimeLocal(`${day}T${s.end}`, s.timezone);
    if (end) ends.push(end.getTime() + 60_000); // the last minute is inside
  }
  return ends.length === 0 ? null : new Date(Math.min(...ends));
}

/** The end of the access these grants give together, and why; null when none is in sight. */
export function accessEnd(grants: readonly GrantWindow[], now: Date): AccessEnd | null {
  let t = now;
  // One step per window that follows on from the one before (23:59 to 00:00, or the next grant).
  for (let i = 0; i < 20; i++) {
    const reasons = grants.map((g) => classifyGrant(g, t));
    const open = grants.filter((_, k) => reasons[k] === "allow");
    if (open.length === 0) {
      const why = reasons.find((r) => r === "off_schedule") ?? reasons.find((r) => r === "expired") ?? reasons[0];
      return why ? { at: t, reason: why } : null;
    }
    const ends = open.map((g) => grantEnd(g, t));
    if (ends.some((e) => e === null)) return null;
    const next = new Date(Math.max(...ends.map((e) => e!.getTime())));
    if (next <= t || next.getTime() - now.getTime() > HORIZON_MS) return null;
    t = next;
  }
  return null;
}
