import { isIP } from "node:net";

/** How far back a person's own access is read. */
export const LOOK_BACK_DAYS = 90;
const DAY = 86_400_000;
/** Before this there is no habit to compare with: a new person, or hardly any access. */
const KNOWN_FOR = 7 * DAY, KNOWN_OPENS = 5;
const HOURS_OPENS = 20, HOURS_DAYS = 10;
/** An hour is usual when the person ever connected within this many hours of it. */
const HOURS_NEAR = 2;

export interface Opened { at: Date; ip: string | null }
export type Unusual = "network" | "hour";

/**
 * The network an address counts as: IPv4 by its first 16 bits, IPv6 by its
 * first 32. A home line or a phone gets another address every few days, mostly
 * out of the same block; telling of each would teach people to ignore it.
 */
export function networkOf(ip: string | null | undefined): string | null {
  let s = (ip ?? "").trim().toLowerCase();
  if (s.startsWith("::ffff:") && isIP(s.slice(7)) === 4) s = s.slice(7);
  const v = isIP(s);
  if (v === 4) return s.split(".").slice(0, 2).join(".");
  if (v !== 6) return null;
  const [head, tail] = s.split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  if (left.length < 2 && tail === undefined) return null;
  return [left[0], left[1]].map((g) => parseInt(g || "0", 16).toString(16)).join(":");
}

/** A connection its person said was not them, and when they said so. */
export interface Denied { ip: string | null; at: Date }

/**
 * Without what somebody else did in the person's name: what came from a network
 * they disowned, up to when they said so, is no habit of theirs. What comes from
 * it later counts again, so that a mistaken click is not told of forever.
 */
export function ownOnly<T extends Opened>(before: T[], denied: Denied[]): T[] {
  return before.filter((o) => !denied.some((d) => o.at <= d.at && networkOf(d.ip) !== null && networkOf(o.ip) === networkOf(d.ip)));
}

/** The hour of the day (0-23) in a zone. */
export function hourIn(at: Date, zone: string): number {
  return Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: zone }).format(at));
}

/**
 * What is unusual about a connection, given the person's earlier ones. Each
 * thing is told of once by itself: the next connection finds this one.
 */
export function unusual(now: Opened, before: Opened[], zone: string): Unusual[] {
  const since = now.at.getTime() - LOOK_BACK_DAYS * DAY;
  const past = before.filter((o) => o.at.getTime() >= since && o.at <= now.at);
  if (past.length < KNOWN_OPENS) return [];
  const out: Unusual[] = [];
  const oldest = Math.min(...past.map((o) => o.at.getTime()));
  const net = networkOf(now.ip);
  if (net && now.at.getTime() - oldest >= KNOWN_FOR && !past.some((o) => networkOf(o.ip) === net)) out.push("network");
  if (past.length >= HOURS_OPENS && new Set(past.map((o) => o.at.toISOString().slice(0, 10))).size >= HOURS_DAYS) {
    const h = hourIn(now.at, zone);
    const near = (x: number) => Math.min(Math.abs(x - h), 24 - Math.abs(x - h)) <= HOURS_NEAR;
    if (!past.some((o) => near(hourIn(o.at, zone)))) out.push("hour");
  }
  return out;
}

/** The reasons as sentences, for the mail, the chat message and the audit log. */
export function unusualText(what: Unusual[], firstOnSite: boolean): string[] {
  return [
    ...(what.includes("network") ? [`Their network is not in their access records of the last ${LOOK_BACK_DAYS} days.`] : []),
    ...(what.includes("hour") ? [`They have not connected around this hour in the last ${LOOK_BACK_DAYS} days.`] : []),
    ...(firstOnSite ? ["It is also their first time on this resource."] : []),
  ];
}
