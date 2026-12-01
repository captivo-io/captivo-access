import { NextRequest, NextResponse } from "next/server";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { listGroupMappings, createGroupMapping } from "@/lib/directory/mappings";
import { getDirectory } from "@/lib/directory/config";
import { directoryAdmin } from "@/lib/directory/admin-guard";
import { withTenantRoute } from "@/lib/tenant/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// ?directoryId= lists one directory's mappings; without it, every mapping.
export const GET = withTenantRoute(async (req: NextRequest) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const directoryId = req.nextUrl.searchParams.get("directoryId") ?? undefined;
  return NextResponse.json({ mappings: await listGroupMappings(directoryId || undefined) });
});

// A mapping belongs to one directory: its groups are matched only against that
// directory's answer at sign-in.
export const POST = withTenantRoute(async (req: NextRequest) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const body = await req.json().catch(() => null);
  if (!body || typeof body.groupDN !== "string" || typeof body.directoryId !== "string" || !body.directoryId || (body.kind !== "ROLE" && body.kind !== "SITE")) {
    return NextResponse.json({ ok: false, error: "Invalid request." }, { status: 400 });
  }
  const result = await createGroupMapping({
    directoryId: body.directoryId,
    groupDN: body.groupDN,
    kind: body.kind,
    role: body.kind === "ROLE" ? body.role ?? null : null,
    siteId: body.kind === "SITE" ? body.siteId ?? null : null,
    enabled: body.enabled !== false,
  });
  if (result.ok) {
    const dir = await getDirectory(body.directoryId);
    await recordAdminAction({
      actor: { id: g.admin.id, email: g.admin.email },
      action: "config.directory_mapping_create",
      targetType: "mapping",
      summary: `Mapped ${String(body.groupDN).trim()} in ${dir?.name ?? "a directory"} to ${body.kind === "ROLE" ? `the ${String(body.role).toLowerCase()} role` : "a resource"}`,
      metadata: { directoryId: body.directoryId },
      clientIp: clientIp(req.headers) ?? null,
    });
  }
  return NextResponse.json(result, { status: result.ok ? 200 : 400 });
});
