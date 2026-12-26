import { db } from "@/lib/db";
import { generateToken, LEGACY_SCAN_MAX, sha256, TOKEN_LENGTH, verifyTokenHash } from "./tokens";
import { resolvedInviteTtlHours } from "@/lib/settings/platform";
import type { Role } from "@/generated/prisma/enums";
import { revokeTickets } from "@/lib/gateway/ticket-revoke";

// Admin-issued passkey reset: the person's passkeys, recovery app and console
// sessions go at once (whoever holds the lost device holds the app too), and a one-time link lets them register a new passkey for the same
// account. The link lives as long as an invite (the policy's invite TTL).

/** Why an admin may not reset this person's passkeys, or null when they may. */
export function resetRefusal(
  actorId: string,
  target: { id: string; status: string; centerRole: string | null; role: Role },
  /** Linked to Captivo ID (lib/auth/id-linked.ts): a new passkey would not sign them in. */
  linked = false,
): string | null {
  if (target.id === actorId) return "cannot_reset_self";
  // Captivo ID members sign in through their organisation, not a passkey here.
  if (target.centerRole || linked) return "managed_by_center";
  if (target.role === "PLATFORM") return "not_found";
  if (target.status !== "ACTIVE") return "user_disabled";
  return null;
}

export async function resetPasskeys(userId: string, createdById: string): Promise<{ id: string; token: string; removed: number; expiresAt: Date }> {
  const token = generateToken();
  const tokenHash = sha256(token);
  const expiresAt = new Date(Date.now() + (await resolvedInviteTtlHours()) * 3600_000);
  const reset = await db.$transaction(async (tx) => {
    const removed = await tx.passkey.deleteMany({ where: { userId } });
    await tx.totpSecret.deleteMany({ where: { userId } });
    await tx.session.deleteMany({ where: { userId } });
    // Only the newest link works.
    await tx.passkeyReset.deleteMany({ where: { userId, usedAt: null } });
    const r = await tx.passkeyReset.create({ data: { userId, tokenHash, expiresAt, createdById } });
    return { id: r.id, token, removed: removed.count, expiresAt };
  });
  // Every sign-in ended above: so do the SSH commands and .rdp files issued from them.
  await revokeTickets({ userIds: [userId] }, "session_ended");
  return reset;
}

/** The live reset a token belongs to, with its person; null when unknown, used or expired. */
export async function verifyPasskeyReset(token: string) {
  if (!token) return null;
  const open = { usedAt: null, expiresAt: { gt: new Date() } };
  const include = { user: { select: { id: true, email: true, name: true, status: true } } };
  const hit = await db.passkeyReset.findFirst({ where: { ...open, tokenHash: sha256(token) }, include });
  if (hit || token.length !== TOKEN_LENGTH) return hit;
  // Links from before 2.111.0 carry an argon2 hash, which cannot be looked up.
  const live = await db.passkeyReset.findMany({ where: { ...open, tokenHash: { startsWith: "$argon2" } }, include, take: LEGACY_SCAN_MAX });
  for (const r of live) {
    if (await verifyTokenHash(token, r.tokenHash)) return r;
  }
  return null;
}
