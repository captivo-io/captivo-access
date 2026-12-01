import { NextRequest, NextResponse } from "next/server";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { deleteDirectory, getDirectory, saveDirectory } from "@/lib/directory/config";
import { parseDirectoryInput } from "@/lib/directory/shape";
import { directoryAdmin } from "@/lib/directory/admin-guard";
import { withTenantRoute } from "@/lib/tenant/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const GET = withTenantRoute(async (_req: NextRequest, { params }: Ctx) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const d = await getDirectory((await params).id);
  if (!d) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({
    id: d.id, name: d.name, enabled: d.enabled, domain: d.domain, netbiosName: d.netbiosName, upnSuffixes: d.upnSuffixes, emailDomains: d.emailDomains,
    userAttribute: d.userAttribute, priority: d.priority, host: d.host, port: d.port, security: d.security, insecureSkipVerify: d.insecureSkipVerify,
    caCertPem: d.caCertPem, baseDN: d.baseDN, bindDN: d.bindDN, hasBindPassword: d.hasBindPassword, resetUsername: d.resetUsername,
    lastTestedAt: d.lastTestedAt, lastTestOk: d.lastTestOk, lastTestDetail: d.lastTestDetail,
    connectors: d.connectors.map((c) => ({ id: c.id, name: c.name, online: c.online, priority: c.priority })),
  });
});

// Saves the whole directory: connection, matching rules and the connector
// binding (in failover order). A blank bindPassword keeps the stored one.
export const PUT = withTenantRoute(async (req: NextRequest, { params }: Ctx) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const { id } = await params;
  const before = await getDirectory(id);
  if (!before) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = parseDirectoryInput((await req.json().catch(() => ({}))) as Record<string, unknown>);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const r = await saveDirectory(id, parsed.value);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.error === "connector_not_found" ? 400 : r.error === "not_found" ? 404 : 409 });
  const was = before.connectors.map((c) => c.id).join(",");
  const now = parsed.value.connectorIds.join(",");
  await recordAdminAction({
    actor: { id: g.admin.id, email: g.admin.email },
    action: "config.directory_update", targetType: "directory", targetId: id,
    summary: `Updated the directory ${parsed.value.name}${was !== now ? `; connectors: ${parsed.value.connectorIds.length ? now : "none"}` : ""}${before.enabled !== parsed.value.enabled ? (parsed.value.enabled ? "; turned on" : "; turned off") : ""}`,
    metadata: { connectorIds: parsed.value.connectorIds, previousConnectorIds: before.connectors.map((c) => c.id) },
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true });
});

// Removes the directory, its connector binding and its group mappings. People
// it managed become local accounts and keep the access they have.
export const DELETE = withTenantRoute(async (req: NextRequest, { params }: Ctx) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const { id } = await params;
  const gone = await deleteDirectory(id);
  if (!gone) return NextResponse.json({ error: "not_found" }, { status: 404 });
  await recordAdminAction({
    actor: { id: g.admin.id, email: g.admin.email },
    action: "config.directory_delete", targetType: "directory", targetId: id,
    summary: `Removed the directory ${gone.name}${gone.users ? `; ${gone.users} ${gone.users === 1 ? "person it managed is" : "people it managed are"} now local` : ""}`,
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true });
});
