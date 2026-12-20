import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { withTenantRoute } from "@/lib/tenant/request";
import { currentTenantId } from "@/lib/tenant/context";
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";
import { tenantStats, tenantSlugByOrg, tenantSlugAndName } from "@/lib/platform/sql";
import { getPlatformSettings } from "@/lib/settings/platform";
import { sessionActivity } from "@/lib/tenant/center-activity";
import { isValidTimeZone } from "@/lib/time/datetime-local";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * What this workspace tells the Captivo account page about itself.
 *
 * Captivo ID calls this on the workspace's own host, with the shared service
 * secret, to put live numbers on the Access card of the account hub:
 * `{ name, facts }`, where the fact keys are the ones the hub knows how to
 * label. Called on the workspace host on purpose -- the tenant is resolved
 * from the request like everywhere else, so nothing here reaches across
 * tenants -- and the `org` named in the query must be the organisation this
 * workspace is linked to, or the answer is 404: a valid secret alone must not
 * be enough to read one workspace's numbers under another's name.
 *
 * `timeZone` is the workspace's effective display zone (IANA), omitted when it
 * has none: Captivo ID seeds an organisation's zone from it when the
 * organisation never chose one.
 */
export const GET = withTenantRoute(async (req: Request) => {
  const expected = process.env.CAPTIVO_ID_SERVICE_SECRET?.trim() ?? "";
  const given = req.headers.get("x-captivo-service") ?? "";
  if (!expected || !secretMatches(given, expected)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const tenantId = currentTenantId();
  if (tenantId === PLATFORM_TENANT_ID) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const org = new URL(req.url).searchParams.get("org")?.trim() ?? "";
  if (!org) return NextResponse.json({ error: "missing_org" }, { status: 400 });

  // Through the platform function: the app role cannot read "Tenant" under RLS.
  const tenant = await tenantSlugAndName(tenantId);
  if (!tenant || (await tenantSlugByOrg(org)) !== tenant.slug) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const stats = (await tenantStats()).get(tenantId);
  const zone = (await getPlatformSettings()).displayTimezone;
  const timeZone = zone && isValidTimeZone(zone) ? zone : null;
  // activity24h: the sessions behind sessions24h, by the hour they started
  // (lib/tenant/center-activity.ts), in the workspace's display zone.
  const activity24h = stats ? await sessionActivity(tenantId, zone) : null;
  const facts: Record<string, number | string> = stats
    ? {
        sites: stats.sites,
        connectors: stats.connectors,
        connectorsOnline: stats.connectorsOnline,
        sessions24h: stats.sessions24h,
        ...(activity24h !== null ? { activity24h } : {}),
        ...(stats.lastActivity ? { lastActivity: stats.lastActivity.toISOString() } : {}),
      }
    : {};

  return NextResponse.json({ name: tenant.name, facts, ...(timeZone ? { timeZone } : {}) }, { headers: { "Cache-Control": "no-store" } });
});

function secretMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
