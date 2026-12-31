import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { userLinkedNow } from "@/lib/auth/local-sign-in";
import { db } from "@/lib/db";
import { verifyTotp } from "@/lib/auth/totp";
import { encrypt } from "@/lib/crypto";
import { recordAdminAction } from "@/lib/audit/admin";
import { sendMail } from "@/lib/email/mailer";
import { recoveryAppEmail } from "@/lib/email/templates";
import { workspaceView } from "@/lib/mobile/views";
import { clientIp } from "@/lib/request-ip";
import { withTenantRoute } from "@/lib/tenant/request";
import { afterCommit } from "@/lib/tenant/context";

/** Whoever holds the recovery app can add a passkey later: setting, replacing or removing it is written down and told to the owner, like a passkey. */
async function recoveryAppChanged(req: NextRequest, user: { id: string; email: string; name: string }, change: "set up" | "replaced" | "removed"): Promise<void> {
  const ip = clientIp(req.headers) ?? null;
  await recordAdminAction({
    actor: { id: user.id, email: user.email },
    action: change === "removed" ? "auth.recovery_app_removed" : "auth.recovery_app_set",
    targetType: "user",
    targetId: user.id,
    summary: `${user.email} ${change === "set up" ? "set up a recovery app" : change === "replaced" ? "replaced their recovery app" : "removed their recovery app"}`,
    metadata: { change },
    clientIp: ip,
  });
  try {
    const ws = await workspaceView();
    const mail = recoveryAppEmail({ name: user.name, workspace: ws.slug ?? ws.name, change, ip, userAgent: req.headers.get("user-agent"), consoleUrl: ws.origin });
    await afterCommit(() => sendMail({ to: user.email, ...mail }));
  } catch (e) {
    console.warn(`[auth] recovery app notice not sent for ${user.id}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export const POST = withTenantRoute(async (req: NextRequest) => {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // A user linked to Captivo ID sets up two-step there (lib/auth/id-linked.ts).
  if (await userLinkedNow(user)) {
    return NextResponse.json({ error: "managed_by_captivo" }, { status: 403 });
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const secret = typeof body.secret === "string" ? body.secret : "";
  if (!code || !secret) {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }
  if (!verifyTotp(code, secret)) {
    return NextResponse.json({ error: "invalid_code" }, { status: 400 });
  }

  const before = await db.totpSecret.findUnique({ where: { userId: user.id }, select: { confirmedAt: true } });
  await db.totpSecret.upsert({
    where: { userId: user.id },
    create: { userId: user.id, secret: encrypt(secret), confirmedAt: new Date() },
    update: { secret: encrypt(secret), confirmedAt: new Date() },
  });

  await recoveryAppChanged(req, user, before?.confirmedAt ? "replaced" : "set up");
  return NextResponse.json({ ok: true });
});

export const DELETE = withTenantRoute(async (req: NextRequest) => {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const gone = await db.totpSecret.deleteMany({ where: { userId: user.id } });
  if (gone.count > 0) await recoveryAppChanged(req, user, "removed");
  return NextResponse.json({ ok: true });
});
