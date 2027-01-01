import { classifyGrant } from "./classify";

// Asking for more time on access that is about to end, and telling people that
// it ends. Pure: the vendor's page, the request route and the hourly job share it.

const HOUR = 3_600_000;
/** How long before its end more time can be asked for. */
export const EXTEND_WITHIN_MS = 7 * 24 * HOUR;
/** How long before its end the person is told by mail. */
export const TELL_BEFORE_MS = 24 * HOUR;
/** Access given for less than this ends as planned: nobody is told. */
export const TELL_FROM_MS = 48 * HOUR;

export interface ExtendGrant {
  id: string;
  siteId: string;
  status: "ACTIVE" | "REVOKED" | "DENIED";
  startsAt: Date | null;
  endsAt: Date | null;
  requiresApproval: boolean;
  approvedAt: Date | null;
  schedule: unknown;
}

const dead = new Set(["revoked", "denied", "expired"]);

/** Something else of the same person on the same resource lasts longer, or waits for a decision. */
function covered(g: ExtendGrant, all: ExtendGrant[], now: Date): boolean {
  return all.some((o) => {
    if (o.id === g.id || o.siteId !== g.siteId) return false;
    const c = classifyGrant(o, now);
    if (dead.has(c)) return false;
    return c === "pending_approval" || !o.endsAt || o.endsAt > g.endsAt!;
  });
}

/** Whether more time may be asked for on this grant now. `all`: the person's grants. */
export function canExtend(g: ExtendGrant, all: ExtendGrant[], now: Date): boolean {
  if (!g.endsAt || g.endsAt.getTime() - now.getTime() > EXTEND_WITHIN_MS) return false;
  const c = classifyGrant(g, now);
  return (c === "allow" || c === "off_schedule") && !covered(g, all, now);
}

/** Whether to tell the person now that this access ends. `toldFor`: the end they were told about. */
export function tellEnding(g: ExtendGrant & { createdAt: Date; toldFor: Date | null }, all: ExtendGrant[], now: Date): boolean {
  if (!canExtend(g, all, now)) return false;
  const end = g.endsAt!.getTime();
  if (end - now.getTime() > TELL_BEFORE_MS || g.toldFor?.getTime() === end) return false;
  return end - (g.startsAt ?? g.approvedAt ?? g.createdAt).getTime() >= TELL_FROM_MS;
}
