// The passwords a resource had before the current one.
//
// A password is replaced in two ways: a rotation sets a new one on the target,
// or an administrator types one into the resource form. Either used to leave the
// old value nowhere, so a password that was rotated and then overwritten by hand
// (the saved one no longer matching the machine) could not be found again. Each
// replacement now keeps the previous value, still sealed to the connector keys,
// so the same "Reveal" that opens the current password can open an earlier one.
//
// A sealed value opens only for the target it was sealed for, so an entry carries
// the host, port and user name it belonged to: the resource may have been edited
// since.

import { Prisma } from "@/generated/prisma/client";
import { isSealed } from "@/lib/vault/seal";
import { sealsOf } from "@/lib/vault/store";

import { HISTORY_KEEP } from "@/lib/vault/history-limit";

export { HISTORY_KEEP };

export type HistoryWhy = "rotated" | "replaced";

export type HistoryEntry = {
  at: string;
  why: HistoryWhy;
  target: { host: string; port: number; username: string };
  seals: Record<string, string>;
};

export function readHistory(v: unknown): HistoryEntry[] {
  if (!Array.isArray(v)) return [];
  const out: HistoryEntry[] = [];
  for (const e of v) {
    if (!e || typeof e !== "object") continue;
    const x = e as Record<string, unknown>;
    const t = x.target as Record<string, unknown> | undefined;
    if (typeof x.at !== "string" || (x.why !== "rotated" && x.why !== "replaced")) continue;
    if (!t || typeof t.host !== "string" || typeof t.port !== "number" || typeof t.username !== "string") continue;
    if (!x.seals || typeof x.seals !== "object" || Array.isArray(x.seals)) continue;
    const seals: Record<string, string> = {};
    for (const [k, val] of Object.entries(x.seals as Record<string, unknown>)) if (typeof val === "string" && isSealed(val)) seals[k] = val;
    if (!Object.keys(seals).length) continue;
    out.push({ at: x.at, why: x.why, target: { host: t.host, port: t.port, username: t.username }, seals });
  }
  return out;
}

type Row = {
  secret: string;
  sealedTo: string | null;
  extraSeals?: unknown;
  secretSource?: string | null;
  secretKind?: string;
  targetHost: string;
  targetPort: number;
  username: string;
  history?: unknown;
};

/**
 * The history column's next value when `row`'s password is about to be replaced,
 * or `undefined` when there is nothing worth keeping: a password that is not
 * sealed yet, a reference to the customer's own vault, a key or a certificate.
 */
export function historyAfterReplacing(row: Row, why: HistoryWhy, now: Date = new Date()): Prisma.InputJsonValue | undefined {
  if (row.secretSource || (row.secretKind && row.secretKind !== "PASSWORD")) return undefined;
  const seals = sealsOf(row);
  if (!Object.keys(seals).length) return undefined;
  const kept = readHistory(row.history);
  const same = (a: Record<string, string>) => Object.keys(a).length === Object.keys(seals).length && Object.entries(seals).every(([k, v]) => a[k] === v);
  if (kept[0] && same(kept[0].seals)) return undefined;
  const entry: HistoryEntry = { at: now.toISOString(), why, target: { host: row.targetHost, port: row.targetPort, username: row.username }, seals };
  return [entry, ...kept].slice(0, HISTORY_KEEP) as unknown as Prisma.InputJsonValue;
}
