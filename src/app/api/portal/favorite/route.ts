import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/current-user";
import { setFavorite } from "@/lib/portal/favorites";
import { withTenantRoute } from "@/lib/tenant/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Keep a resource at the top of My access, or stop: {siteId, on}. Only one the
// person has, or had, a grant for; any other id is not found.
export const POST = withTenantRoute(async (req: Request) => {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const b = (await req.json().catch(() => null)) as { siteId?: unknown; on?: unknown } | null;
  if (!b || typeof b.siteId !== "string" || !b.siteId || b.siteId.length > 64 || typeof b.on !== "boolean") return NextResponse.json({ error: "bad_request" }, { status: 400 });
  if (b.on && !(await db.accessGrant.count({ where: { userId: user.id, siteId: b.siteId } }))) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!(await setFavorite(user.id, b.siteId, b.on))) return NextResponse.json({ error: "too_many" }, { status: 409 });
  return NextResponse.json({ ok: true });
});
