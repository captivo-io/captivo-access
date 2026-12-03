import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { db } from "@/lib/db";
import { clientIp } from "@/lib/request-ip";
import { withTenantRoute } from "@/lib/tenant/request";
import { recordAdminAction } from "@/lib/audit/admin";
import { emergencyEnableRefusal, mailOwnersAboutEmergency, userLinkedNow } from "@/lib/auth/local-sign-in";

/**
 * Turn one of the owner's own passkeys into an emergency passkey, or back
 * (lib/auth/id-linked.ts). Body: { on: boolean }.
 *
 * On: owners of a workspace linked to Captivo ID only, on a session whose
 * Captivo ID sign-in is fresh (prompt=login), at most two. The passkey is
 * enabled again if it was disabled. Audited and mailed to every owner.
 * Off: always allowed for the person's own passkey; the passkey stays,
 * disabled, so it can be chosen again later. Audited.
 */
export const POST = withTenantRoute(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.on !== "boolean") return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  const on = body.on;

  const { id } = await params;
  const passkey = await db.passkey.findFirst({ where: { id, userId: user.id }, select: { id: true, label: true, emergency: true } });
  if (!passkey) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!(await userLinkedNow(user))) return NextResponse.json({ error: "not_linked" }, { status: 400 });
  if (passkey.emergency === on) return NextResponse.json({ ok: true });

  const ip = clientIp(req.headers) ?? null;
  if (on) {
    const refusal = await emergencyEnableRefusal(user);
    if (refusal) return NextResponse.json({ error: refusal }, { status: 403 });
    await db.passkey.update({ where: { id: passkey.id }, data: { emergency: true, disabledAt: null } });
  } else {
    await db.passkey.update({ where: { id: passkey.id }, data: { emergency: false, disabledAt: new Date() } });
  }
  await recordAdminAction({
    actor: { id: user.id, email: user.email },
    action: on ? "auth.emergency_passkey_on" : "auth.emergency_passkey_off",
    targetType: "user",
    targetId: user.id,
    summary: `${user.email} turned ${on ? "on" : "off"} the emergency passkey "${passkey.label}"`,
    metadata: { passkeyId: passkey.id },
    clientIp: ip,
  });
  if (on) await mailOwnersAboutEmergency("enabled", user, passkey.label, ip);
  return NextResponse.json({ ok: true });
});
