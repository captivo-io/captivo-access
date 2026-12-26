import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { can } from "@/lib/auth/roles";
import { db } from "@/lib/db";
import { withTenantRoute } from "@/lib/tenant/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const DELETE = withTenantRoute(async (_req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  // One list for the whole workspace: deleting takes it from everybody, so
  // reading the console is not enough.
  if (!can(user.role, "approve_grants")) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const { id } = await params;
  // deleteMany (not delete) so a double-delete returns ok, not a 500 on a missing row.
  await db.notification.deleteMany({ where: { id } });
  return NextResponse.json({ ok: true });
});
