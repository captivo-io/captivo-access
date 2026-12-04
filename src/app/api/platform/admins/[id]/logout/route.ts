import { NextResponse } from "next/server";
import { CONFIRM_REQUIRED, confirmed, jsonBody, platformRoute } from "@/lib/platform/route";
import { endPlatformAdminSessions } from "@/lib/platform/admins";
import { recordPlatformAction } from "@/lib/platform/audit";
import { currentSessionId } from "@/lib/auth/session";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

// End an operator's sessions. On your own row the sign-in in use is kept. Must be confirmed.
export const POST = platformRoute(async ({ req, actor, ip, params }) => {
  if (!confirmed(await jsonBody(req))) return CONFIRM_REQUIRED();
  const id = params.id ?? "";
  const self = id === actor.id;
  const keep = self ? await currentSessionId() : null;
  const n = await endPlatformAdminSessions(id, keep);
  const target = self ? actor.email : (await db.user.findUnique({ where: { id }, select: { email: true } }))?.email ?? id;
  await recordPlatformAction({ actor, action: "platform.admin.force_logout", targetType: "user", targetId: id, clientIp: ip, summary: `Ended ${n} ${self ? "other " : ""}platform session(s) of ${target}`, metadata: { sessions: n, keptCurrent: !!keep } });
  return NextResponse.json({ ok: true, sessions: n, keptCurrent: !!keep });
});
