import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { db } from "@/lib/db";
import { withTenantRoute } from "@/lib/tenant/request";
import { recordAdminAction } from "@/lib/audit/admin";
import { userLinkedNow } from "@/lib/auth/local-sign-in";

/**
 * Remove the local sign-in a user linked to Captivo ID no longer uses: every
 * passkey except emergency ones, and the recovery app. Only for linked users;
 * anyone else manages their passkeys one by one on the same page.
 */
export const DELETE = withTenantRoute(async () => {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!(await userLinkedNow(user))) return NextResponse.json({ error: "not_linked" }, { status: 400 });

  const passkeys = await db.passkey.deleteMany({ where: { userId: user.id, emergency: false } });
  const totp = await db.totpSecret.deleteMany({ where: { userId: user.id } });
  if (passkeys.count || totp.count) {
    await recordAdminAction({
      actor: { id: user.id, email: user.email },
      action: "auth.local_credentials_removed",
      targetType: "user",
      targetId: user.id,
      summary: `${user.email} removed their leftover local sign-in (${passkeys.count} passkey${passkeys.count === 1 ? "" : "s"}${totp.count ? ", recovery app" : ""})`,
      metadata: { passkeys: passkeys.count, recovery: totp.count > 0 },
    });
  }
  return NextResponse.json({ ok: true, passkeys: passkeys.count, recovery: totp.count > 0 });
});
