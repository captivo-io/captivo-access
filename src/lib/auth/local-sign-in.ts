import { db } from "@/lib/db";
import { currentTenantId } from "@/lib/tenant/context";
import { getOidcConfig } from "@/lib/auth/oidc-config";
import { recordAdminAction } from "@/lib/audit/admin";
import { afterCommit } from "@/lib/tenant/context";
import { sendMail, getAdminEmails } from "@/lib/email/mailer";
import { emergencyPasskeyEmail, localSignInRetiredEmail, localSignInRetiredOwnersEmail } from "@/lib/email/templates";
import { workspaceView } from "@/lib/mobile/views";
import { EMERGENCY_PASSKEY_MAX, isWorkspaceOwner, reauthFresh, userLinked, workspaceLinked, type UserLinkFacts } from "./id-linked";
import { currentSignIn } from "./session";

/**
 * The database side of lib/auth/id-linked.ts: reading whether this workspace
 * and a user are linked to Captivo ID, retiring a linked user's local sign-in,
 * and telling the owners about emergency passkeys.
 */

/** This request's workspace signs in through Captivo ID and belongs to an organisation. */
export async function workspaceLinkedNow(): Promise<boolean> {
  const tenantId = currentTenantId();
  const [tenant, cfg] = await Promise.all([
    db.tenant.findUnique({ where: { id: tenantId }, select: { captivoOrgId: true } }).catch(() => null),
    getOidcConfig(),
  ]);
  return workspaceLinked({ tenantId, captivoOrgId: tenant?.captivoOrgId ?? null, providerIsCaptivoId: !!cfg?.enabled && cfg.isPlatform });
}

export async function userLinkedNow(u: UserLinkFacts): Promise<boolean> {
  return userLinked(await workspaceLinkedNow(), u);
}

/** The workspace owners' addresses (centre OWNER, active); the admins when there are none. */
export async function ownerEmails(): Promise<string[]> {
  const owners = await db.user.findMany({ where: { centerRole: "OWNER", status: "ACTIVE" }, select: { email: true } });
  if (owners.length) return owners.map((o) => o.email);
  return getAdminEmails();
}

/**
 * A linked user tried a local credential: disable their local passkeys (all
 * but emergency ones) and recovery app, keep them so an owner can choose an
 * emergency passkey from them, and, the first time only, mail the person and
 * the owners and write the audit row. Never throws into the sign-in.
 */
export async function retireLocalSignIn(
  user: { id: string; email: string; name: string },
  ctx: { ip: string | null; via: "passkey" | "recovery" },
): Promise<{ first: boolean }> {
  const now = new Date();
  try {
    await db.passkey.updateMany({ where: { userId: user.id, emergency: false, disabledAt: null }, data: { disabledAt: now } });
    await db.totpSecret.updateMany({ where: { userId: user.id, disabledAt: null }, data: { disabledAt: now } });
    const marked = await db.user.updateMany({ where: { id: user.id, localSignInRetiredAt: null }, data: { localSignInRetiredAt: now } });
    if (marked.count === 0) return { first: false };
  } catch (e) {
    console.warn(`[auth] could not retire local sign-in for ${user.id}: ${e instanceof Error ? e.message : String(e)}`);
    return { first: false };
  }

  await recordAdminAction({
    actor: { id: user.id, email: user.email },
    action: "auth.local_sign_in_disabled",
    targetType: "user",
    targetId: user.id,
    summary: `Local sign-in disabled for ${user.email}: the account is managed by Captivo ID`,
    metadata: { via: ctx.via },
    clientIp: ctx.ip,
  });

  try {
    const ws = await workspaceView();
    const workspace = ws.slug ?? ws.name;
    const mine = localSignInRetiredEmail({ name: user.name, workspace, consoleUrl: ws.origin });
    await afterCommit(() => sendMail({ to: user.email, ...mine }));
    const to = (await ownerEmails()).filter((e) => e.toLowerCase() !== user.email.toLowerCase());
    if (to.length) {
      const theirs = localSignInRetiredOwnersEmail({ userName: user.name, userEmail: user.email, workspace, consoleUrl: ws.origin });
      await afterCommit(() => sendMail({ to, ...theirs }));
    }
  } catch (e) {
    console.warn(`[auth] local sign-in notice not sent for ${user.id}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { first: true };
}

/** Mail every owner about an emergency passkey being used or turned on. Never throws. */
export async function mailOwnersAboutEmergency(
  kind: "used" | "enabled",
  user: { email: string; name: string },
  passkey: string,
  ip: string | null,
): Promise<void> {
  try {
    const ws = await workspaceView();
    const to = await ownerEmails();
    if (!to.length) return;
    const m = emergencyPasskeyEmail({ kind, userName: user.name, userEmail: user.email, workspace: ws.slug ?? ws.name, passkey, ip, consoleUrl: ws.origin });
    await afterCommit(() => sendMail({ to, ...m }));
  } catch (e) {
    console.warn(`[auth] emergency passkey notice not sent: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Why this signed-in user may not turn on (or add) an emergency passkey now,
 * or null when they may: owners only, a fresh Captivo ID sign-in on this
 * session (prompt=login, within REAUTH_WINDOW_MS), and at most two.
 */
export async function emergencyEnableRefusal(user: { id: string; centerRole: string | null }, now = new Date()): Promise<"owners_only" | "reauth_required" | "emergency_limit" | null> {
  if (!isWorkspaceOwner(user)) return "owners_only";
  const signIn = await currentSignIn();
  if (!signIn || !reauthFresh(signIn, now)) return "reauth_required";
  const count = await db.passkey.count({ where: { userId: user.id, emergency: true } });
  if (count >= EMERGENCY_PASSKEY_MAX) return "emergency_limit";
  return null;
}
