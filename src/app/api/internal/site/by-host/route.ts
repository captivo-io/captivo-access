import { NextRequest, NextResponse } from "next/server";
import { workspaceTimeZone } from "@/lib/settings/timezone";
import { candidatesFor, routeMembers, siteRoutingSelect } from "@/lib/connector/route";
import { timingSafeEqualStr } from "@/lib/secure-compare";
import { db } from "@/lib/db";
import { effectiveSiteRecording } from "@/lib/recording/effective";
import { resolvedRecordingConsentRequired, resolvedClipboardDefault, resolvedWatermarkDefault, resolvedKeystrokeLoggingMode, resolvedWebAppFileTransferDefault } from "@/lib/settings/platform";
import { effectiveKeystrokeLogging } from "@/lib/keystroke/policy";
import { recordingEnabled } from "@/lib/recording/enabled";
import { requireDataplaneSecret, resolveTenantByHostname, withTenantFrom } from "@/lib/tenant/internal";
import { currentTenantId } from "@/lib/tenant/context";
import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { consoleDomain } from "@/lib/tenant/console-domain";
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";
import { tenantSlugAndName } from "@/lib/platform/sql";

/**
 * Where a signed-out visitor of this site signs in: the workspace's own
 * console on Cloud (its sign-in cookie is set on `.<slug>.<CONSOLE_DOMAIN>`,
 * which covers the app hosts; the platform console's would not). Null
 * self-hosted, where MANAGER_PUBLIC_URL is the one console.
 */
async function loginOrigin(): Promise<string | null> {
  const cd = consoleDomain();
  const tenantId = currentTenantId();
  if (!multiTenantEnabled() || !cd || tenantId === PLATFORM_TENANT_ID) return null;
  const t = await tenantSlugAndName(tenantId).catch(() => null);
  return t ? `https://${t.slug}.${cd.toLowerCase()}` : null;
}

function dataplaneAuthorized(req: NextRequest): boolean {
  const s = process.env.DATAPLANE_SECRET;
  return !!s && timingSafeEqualStr(req.headers.get("x-dataplane-secret"), s);
}

async function tenantFromReq(req: NextRequest): Promise<string | null> {
  const body = (await req.clone().json().catch(() => ({}))) as Record<string, unknown>;
  const host = typeof body.host === "string" ? body.host : "";
  return host ? resolveTenantByHostname(host) : null;
}

async function handler(req: NextRequest) {
  if (!dataplaneAuthorized(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const host = typeof body.host === "string" ? body.host : "";
  const hostname = host.toLowerCase().trim();
  if (!hostname) return NextResponse.json({ error: "no_site" }, { status: 404 });

  // Host is client-controlled and hostnames are only unique per-tenant; the
  // POST export below resolves the tenant from it first (withTenantFrom), so
  // this lookup runs already scoped in cloud (RLS) via the ambient `db`.
  const site = await db.site.findFirst({
    where: { hostname },
    select: { id: true, ...siteRoutingSelect, upstreamUrl: true, insecureSkipVerify: true, sendPublicHost: true, recordSessions: true, clipboardMode: true, accessMode: true, watermark: true, keystrokeLogging: true, fileTransferMode: true },
  });
  if (!site) return NextResponse.json({ error: "no_site" }, { status: 404 });

  const recordSessions = await effectiveSiteRecording(site.recordSessions);
  const members = routeMembers(site).eligible;
  const watermark = site.accessMode === "TRANSPARENT" && (site.watermark ?? (await resolvedWatermarkDefault()));
  return NextResponse.json({
    siteId: site.id,
    connectorId: members[0]?.id ?? site.connectorId,
    connectors: candidatesFor(members),
    tenantId: currentTenantId(),
    loginOrigin: await loginOrigin(),
    upstreamUrl: site.upstreamUrl,
    insecureSkipVerify: site.insecureSkipVerify,
    // Web apps only: the app is sent its public host (lib/site/validate.ts).
    sendPublicHost: site.accessMode === "TRANSPARENT" && site.sendPublicHost,
    // Runtime-gated, not just the per-Site toggle: if RECORDING_ENABLED is
    // turned off after a Site was configured to record, the dataplane must
    // stop injecting the recorder script and stripping CSP immediately.
    recordSessions,
    // Clipboard control is web-injection based (transparent only); gateway sites
    // manage clipboard in Guacamole, so never inject for them.
    clipboardMode: site.accessMode === "GATEWAY" ? "allow" : (site.clipboardMode ?? (await resolvedClipboardDefault())),
    // Web app file transfer, enforced by the data-plane on attachments and
    // multipart uploads. Other kinds control files elsewhere: "allow" here.
    fileTransferMode: site.accessMode === "TRANSPARENT" ? (site.fileTransferMode ?? (await resolvedWebAppFileTransferDefault())) : "allow",
    accessMode: site.accessMode,
    // DLP watermark for transparent web apps: the data-plane overlays the vendor's
    // email + a live clock on every page (isolated sessions get the same from
    // KasmVNC). Per-site override, else the tenant default.
    watermark,
    // The workspace's zone (IANA) for the watermark's clock; absent when it has none (UTC then).
    ...(await watermarkZone(watermark)),
    // Typed input on a web app (transparent) site, masked in the page for
    // credential fields. Same policy as the gateway descriptor.
    keystrokeLogging: site.accessMode === "TRANSPARENT" && recordSessions && effectiveKeystrokeLogging({
      mode: await resolvedKeystrokeLoggingMode(),
      recordingEnabled: recordingEnabled(),
      recordSessions: site.recordSessions,
      siteFlag: site.keystrokeLogging,
    }),
    // Global consent-gate policy; only meaningful when this site records.
    recordingConsentRequired: recordSessions ? await resolvedRecordingConsentRequired() : false,
  });
}

export const POST = requireDataplaneSecret(withTenantFrom(tenantFromReq)(handler));

// The zone the dataplane's watermark clock reads in (dataplane watermarkScript).
async function watermarkZone(on: boolean): Promise<{ timeZone?: string }> {
  if (!on) return {};
  const zone = await workspaceTimeZone();
  return zone ? { timeZone: zone } : {};
}
