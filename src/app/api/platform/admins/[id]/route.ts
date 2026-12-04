import { NextResponse } from "next/server";
import { CONFIRM_REQUIRED, confirmed, jsonBody, platformRoute } from "@/lib/platform/route";
import { removePlatformAdmin } from "@/lib/platform/admins";
import { PlatformError } from "@/lib/platform/tenants";
import { recordPlatformAction } from "@/lib/platform/audit";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

// Remove a platform operator (never yourself, never the last one). Must be confirmed.
export const DELETE = platformRoute(async ({ req, actor, ip, params }) => {
  if (!confirmed(await jsonBody(req))) return CONFIRM_REQUIRED();
  const id = params.id ?? "";
  const target = await db.user.findUnique({ where: { id }, select: { email: true } });
  try {
    await removePlatformAdmin(id, actor.id);
  } catch (e) {
    if (e instanceof PlatformError) return NextResponse.json({ error: e.code }, { status: e.code === "not_found" ? 404 : 409 });
    throw e;
  }
  await recordPlatformAction({ actor, action: "platform.admin.remove", targetType: "user", targetId: id, clientIp: ip, summary: `Removed platform operator ${target?.email ?? id}` });
  return NextResponse.json({ ok: true });
});
