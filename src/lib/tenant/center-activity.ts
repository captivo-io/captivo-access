import { db } from "@/lib/db";

/**
 * The `activity24h` fact Captivo ID draws as the 24-bar sparkline on the
 * Access card of its Overview.
 *
 * Sessions STARTED in each of the last 24 hours, oldest first, ending with the
 * current hour, as 24 comma-separated integers: the summary contract allows
 * only flat numbers and strings. "A session" is a "Session" row of the
 * workspace (console and portal sign-ins) -- the rows `sessions24h` counts.
 * `sessions24h` counts the ones SEEN in the last 24 hours, so a session started
 * in the window is always in it, and the series' sum never exceeds it.
 *
 * The hours are the workspace's display zone (UTC when it has none): a zone
 * with a half-hour offset starts its buckets at :30 UTC. The window is
 * relative to now, not to the day.
 */

export const ACTIVITY_HOURS = 24;
const HOUR_MS = 3_600_000;

/**
 * Where the oldest of the 24 buckets starts: the start of the current hour
 * in `timeZone`, minus 23 hours. An unknown zone falls back to UTC.
 */
export function activityWindowStart(now: Date, timeZone: string): Date {
  let minutes = now.getUTCMinutes();
  let seconds = now.getUTCSeconds();
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, minute: "2-digit", second: "2-digit" }).formatToParts(now);
    minutes = Number(parts.find((p) => p.type === "minute")?.value ?? minutes);
    seconds = Number(parts.find((p) => p.type === "second")?.value ?? seconds);
  } catch {
    // RangeError: not a zone Intl knows; UTC hours it is.
  }
  const hourStart = now.getTime() - now.getUTCMilliseconds() - (minutes * 60 + seconds) * 1000;
  return new Date(hourStart - (ACTIVITY_HOURS - 1) * HOUR_MS);
}

/** Bucket rows (index from the window start, count) as the fact's string; out-of-range buckets are dropped. */
export function activitySeries(rows: ReadonlyArray<{ b: number | bigint; c: number | bigint }>): string {
  const series = new Array<number>(ACTIVITY_HOURS).fill(0);
  for (const r of rows) {
    const b = Number(r.b);
    if (Number.isInteger(b) && b >= 0 && b < ACTIVITY_HOURS) series[b] += Number(r.c);
  }
  return series.join(",");
}

/**
 * One grouped query on "Session" for the given workspace, served by the
 * ("tenantId", "createdAt") index. Runs on the request's tenant scope, so RLS
 * applies as well. "createdAt" is UTC without a zone, so its epoch is the
 * instant's.
 */
export async function sessionActivity(tenantId: string, timeZone: string | null, now: Date = new Date()): Promise<string> {
  const start = activityWindowStart(now, timeZone ?? "UTC");
  const rows = await db.$queryRaw<{ b: number; c: number }[]>`
    SELECT floor((extract(epoch FROM "createdAt") - ${start.getTime() / 1000}::float8) / 3600)::int AS b,
           count(*)::int AS c
    FROM "Session"
    WHERE "tenantId" = ${tenantId} AND "createdAt" >= ${start}
    GROUP BY 1`;
  return activitySeries(rows);
}
