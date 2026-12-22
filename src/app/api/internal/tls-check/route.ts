import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { consoleOfViewer } from "@/lib/http/viewer-host";
import { resolveTenantBySlug } from "@/lib/tenant/resolve";
import { consoleDomain, slugFromHost } from "@/lib/tenant/console-domain";
import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { resolveTenantByHostname, withTenantFrom } from "@/lib/tenant/internal";

export const dynamic = "force-dynamic";

/**
 * Caddy On-Demand TLS "ask" endpoint. Before issuing a certificate for a
 * hostname, Caddy calls GET /api/internal/tls-check?domain=<host>. Return 200
 * only when <host> is a configured Site or the isolated browser's own host
 * (lib/http/viewer-host.ts), so Caddy issues certs for real vendor
 * apps and never for arbitrary hostnames. 403 otherwise.
 *
 * No secret header: Caddy's `ask` is a plain GET with only ?domain= appended
 * and cannot send DATAPLANE_SECRET. The endpoint reveals only whether a
 * hostname is a configured Site (an attacker learns the same by connecting),
 * so it carries no body and no other data.
 */
async function tenantFromReq(req: NextRequest): Promise<string | null> {
  const domain = req.nextUrl.searchParams.get("domain")?.toLowerCase().trim();
  return domain ? resolveTenantByHostname(domain) : null;
}

async function handler(req: NextRequest) {
  const domain = req.nextUrl.searchParams.get("domain")?.toLowerCase().trim();
  if (!domain) return new NextResponse(null, { status: 403 });
  const site = await db.site.findFirst({ where: { hostname: domain }, select: { id: true } });
  return new NextResponse(null, { status: site ? 200 : 403 });
}

/** The isolated browser's own host: self-hosted, or of a workspace that exists. */
async function viewerHost(domain: string): Promise<boolean> {
  const console = consoleOfViewer(domain);
  if (!console || !multiTenantEnabled()) return !!console;
  const slug = slugFromHost(new URL(console).host, consoleDomain());
  return !!slug && !!(await resolveTenantBySlug(slug));
}

export async function GET(req: NextRequest): Promise<Response> {
  const domain = req.nextUrl.searchParams.get("domain")?.toLowerCase().trim();
  if (domain && (await viewerHost(domain))) return new NextResponse(null, { status: 200 });
  return withTenantFrom(tenantFromReq)(handler)(req);
}
