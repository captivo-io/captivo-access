import { db } from "@/lib/db";
import { isValidTimeZone } from "@/lib/time/datetime-local";
import { getPlatformSettings } from "./platform";

// Resolved display timezone for a user: their own override, else the global
// default, else null (the client falls back to the viewer's browser timezone).
export async function resolvedDisplayTimezone(userId: string): Promise<string | null> {
  const [user, s] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: { timezone: true } }),
    getPlatformSettings(),
  ]);
  return user?.timezone ?? s.displayTimezone ?? null;
}

/**
 * The workspace's effective display zone (IANA): the organisation's zone from
 * Captivo ID, or the one set on the policy page; null when none is set. This is
 * the zone for things that belong to the workspace rather than to one viewer:
 * mail, watermarks, deadlines, recurring hours, day buckets. Never a person's
 * own override.
 */
export async function workspaceTimeZone(): Promise<string | null> {
  const z = (await getPlatformSettings()).displayTimezone;
  return z && isValidTimeZone(z) ? z : null;
}
