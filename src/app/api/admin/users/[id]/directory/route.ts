import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { directoryAdmin } from "@/lib/directory/admin-guard";
import { withTenantRoute } from "@/lib/tenant/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Pins the directory a person belongs to (lib/directory/resolve.ts asks it
// first), or with null lets the next sign-in find it again. Settles a person
// found in several directories. The next sign-in reconciles against it.
export const PUT = withTenantRoute(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const { id } = await params;
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (b.directoryId !== null && typeof b.directoryId !== "string") return NextResponse.json({ error: "invalid_directory" }, { status: 400 });
  const user = await db.user.findFirst({ where: { id }, select: { id: true, email: true, centerRole: true } });
  if (!user) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const dir = b.directoryId ? await db.directory.findFirst({ where: { id: b.directoryId as string }, select: { id: true, name: true } }) : null;
  if (b.directoryId && !dir) return NextResponse.json({ error: "directory_not_found" }, { status: 400 });
  await db.user.update({ where: { id }, data: { directoryId: dir?.id ?? null, directoryLastVerifiedAt: null } });
  await recordAdminAction({
    actor: { id: g.admin.id, email: g.admin.email },
    action: "user.directory_pin", targetType: "user", targetId: id,
    summary: dir ? `Set the directory of ${user.email} to ${dir.name}` : `Let the next sign-in find the directory of ${user.email}`,
    metadata: { directoryId: dir?.id ?? null },
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true });
});
