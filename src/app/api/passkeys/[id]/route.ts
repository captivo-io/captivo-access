import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { db } from "@/lib/db";
import { withTenantRoute } from "@/lib/tenant/request";
import { passkeyLabel } from "@/lib/auth/passkey-kind";
import { userLinkedNow } from "@/lib/auth/local-sign-in";
import { recordAdminAction } from "@/lib/audit/admin";

export const DELETE = withTenantRoute(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const passkey = await db.passkey.findUnique({ where: { id }, select: { id: true, userId: true, label: true, emergency: true } });
  if (!passkey || passkey.userId !== user.id) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // Last-passkey guard: prevent the user from locking themselves out of the
  // account. Not for a user linked to Captivo ID: they sign in there, and a
  // passkey here is a leftover (or an owner's emergency passkey) they may drop.
  const linked = await userLinkedNow(user);
  if (!linked) {
    const count = await db.passkey.count({ where: { userId: user.id } });
    if (count <= 1) {
      return NextResponse.json({ error: "last_passkey" }, { status: 400 });
    }
  }

  await db.passkey.delete({ where: { id } });
  if (passkey.emergency) {
    await recordAdminAction({
      actor: { id: user.id, email: user.email },
      action: "auth.emergency_passkey_off",
      targetType: "user",
      targetId: user.id,
      summary: `${user.email} deleted the emergency passkey "${passkey.label}"`,
      metadata: { passkeyId: passkey.id, deleted: true },
    });
  }
  return NextResponse.json({ ok: true });
});

// Rename one of the person's own passkeys.
export const PATCH = withTenantRoute(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const label = passkeyLabel(body.label);
  if (!label) {
    return NextResponse.json({ error: "invalid_label" }, { status: 400 });
  }
  const { id } = await params;
  const res = await db.passkey.updateMany({ where: { id, userId: user.id }, data: { label } });
  if (res.count === 0) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  return NextResponse.json({ ok: true, label });
});
