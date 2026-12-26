import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { updateGroupMapping, deleteGroupMapping } from "@/lib/directory/mappings";
import { directoryAdmin } from "@/lib/directory/admin-guard";
import { withTenantRoute } from "@/lib/tenant/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

async function describe(id: string): Promise<string> {
  const m = await db.groupMapping.findFirst({ where: { id }, select: { groupDN: true, directory: { select: { name: true } } } }).catch(() => null);
  return m ? `${m.groupDN}${m.directory ? ` in ${m.directory.name}` : ""}` : id;
}

export const PATCH = withTenantRoute(async (req: NextRequest, { params }: Ctx) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const r = await updateGroupMapping(id, {
    groupDN: typeof body.groupDN === "string" ? body.groupDN : undefined,
    role: body.role !== undefined ? body.role : undefined,
    siteId: body.siteId !== undefined ? body.siteId : undefined,
    enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
  });
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  await recordAdminAction({
    actor: { id: g.admin.id, email: g.admin.email },
    action: "config.directory_mapping_update",
    targetType: "mapping", targetId: id,
    summary: `Updated the directory mapping ${await describe(id)}`,
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true });
});

export const DELETE = withTenantRoute(async (req: NextRequest, { params }: Ctx) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const { id } = await params;
  const what = await describe(id);
  if (!(await deleteGroupMapping(id))) return NextResponse.json({ error: "not_found" }, { status: 404 });
  await recordAdminAction({
    actor: { id: g.admin.id, email: g.admin.email },
    action: "config.directory_mapping_delete",
    targetType: "mapping", targetId: id,
    summary: `Deleted the directory mapping ${what}`,
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true });
});
