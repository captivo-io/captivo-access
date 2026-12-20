import type { ErasureWait } from "./erasure";

// A day in the zone the recordings list is shown in (UTC when none is given).
const day = (iso: string, zone: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: zone });

/**
 * The line under "Erasure pending" on a recording: who it waits for, and
 * whether that can still happen. Never claims more than is true: an erasure a
 * removed connector owes is said to be unconfirmable, not on its way.
 */
export function erasureNote(w: ErasureWait | undefined | null, zone = "UTC"): string {
  if (!w) return "Removed when its connector confirms";
  if (w.settled) return "Every connector holding it confirmed the erasure. It leaves this list on their next check-in.";
  const offline = w.connectors.filter((c) => !c.online);
  const online = w.connectors.filter((c) => c.online);
  if (offline.length > 0) {
    const names = offline.map((c) => (c.lastSeenAt ? `${c.name} (offline since ${day(c.lastSeenAt, zone)})` : `${c.name} (offline)`)).join(", ");
    return `Waiting for ${names}. Erased when ${offline.length === 1 ? "it reconnects" : "they reconnect"}.`;
  }
  if (online.length > 0) {
    return `Waiting for ${online.map((c) => c.name).join(", ")} to confirm.`;
  }
  if (w.removed > 0) return "Its connector was removed, so this erasure can't be confirmed.";
  return "No connector is left to confirm this erasure.";
}
