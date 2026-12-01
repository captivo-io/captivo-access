import { NextRequest, NextResponse } from "next/server";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { db } from "@/lib/db";
import { listDirectories, saveDirectory } from "@/lib/directory/config";
import { parseDirectoryInput } from "@/lib/directory/shape";
import { directoryAdmin } from "@/lib/directory/admin-guard";
import { assertWithinLimit, LimitError } from "@/lib/tenant/envelope";
import { withTenantRoute } from "@/lib/tenant/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The tenant's directories. The bind password never leaves the server.
export const GET = withTenantRoute(async () => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const dirs = await listDirectories();
  return NextResponse.json({
    directories: dirs.map((d) => ({
      id: d.id, name: d.name, enabled: d.enabled, domain: d.domain, netbiosName: d.netbiosName, upnSuffixes: d.upnSuffixes, emailDomains: d.emailDomains,
      userAttribute: d.userAttribute, priority: d.priority, host: d.host, port: d.port, security: d.security, baseDN: d.baseDN, bindDN: d.bindDN,
      hasBindPassword: d.hasBindPassword, resetUsername: d.resetUsername, lastTestedAt: d.lastTestedAt, lastTestOk: d.lastTestOk,
      connectors: d.connectors.map((c) => ({ id: c.id, name: c.name, online: c.online, priority: c.priority })),
    })),
  });
});

export const POST = withTenantRoute(async (req: NextRequest) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const parsed = parseDirectoryInput(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  try {
    await assertWithinLimit("maxDirectories", await db.directory.count());
  } catch (e) {
    if (e instanceof LimitError) return NextResponse.json({ error: "limit_reached", limit: e.key, max: e.max }, { status: 409 });
    throw e;
  }
  const r = await saveDirectory(null, parsed.value);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.error === "connector_not_found" ? 400 : 409 });
  await recordAdminAction({
    actor: { id: g.admin.id, email: g.admin.email },
    action: "config.directory_create", targetType: "directory", targetId: r.id,
    summary: `Added the directory ${parsed.value.name} (${parsed.value.domain})`,
    metadata: { connectorIds: parsed.value.connectorIds },
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true, id: r.id });
});
