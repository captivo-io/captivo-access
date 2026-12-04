// Platform operators (PLATFORM role) live in the reserved platform tenant, so
// under the platform request scope these are plain tenant-scoped reads/writes.
import { db } from "@/lib/db";
import { createInvite } from "@/lib/auth/invite";
import { consoleDomain } from "@/lib/tenant/console-domain";
import { PlatformError } from "@/lib/platform/tenants";
import { revokeTickets } from "@/lib/gateway/ticket-revoke";

export async function listPlatformAdmins() {
  const [users, invites] = await Promise.all([
    db.user.findMany({ where: { role: "PLATFORM" }, orderBy: { createdAt: "asc" }, select: { id: true, email: true, name: true, status: true, createdAt: true, _count: { select: { passkeys: true, sessions: true } } } }),
    db.invite.findMany({ where: { role: "PLATFORM", usedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: "desc" }, select: { id: true, email: true, name: true, expiresAt: true, createdAt: true } }),
  ]);
  return { users: users.map((u) => ({ id: u.id, email: u.email, name: u.name, status: u.status, createdAt: u.createdAt, passkeys: u._count.passkeys, sessions: u._count.sessions })), invites };
}

export async function invitePlatformAdmin(input: { email: string; name?: string }): Promise<{ id: string; inviteUrl: string; expiresAt: Date }> {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new PlatformError("invalid_email");
  if (await db.user.findFirst({ where: { email }, select: { id: true } })) throw new PlatformError("email_registered");
  if (await db.invite.findFirst({ where: { email, role: "PLATFORM", usedAt: null, expiresAt: { gt: new Date() } }, select: { id: true } })) throw new PlatformError("invite_open");
  const { id, token } = await createInvite({ email, name: input.name?.trim().slice(0, 100) || email, role: "PLATFORM", createdById: null });
  const row = await db.invite.findUnique({ where: { id }, select: { expiresAt: true } });
  const domain = consoleDomain();
  return { id, inviteUrl: domain ? `https://platform.${domain}/invite/${token}` : `/invite/${token}`, expiresAt: row?.expiresAt ?? new Date() };
}

// Removing an operator: never yourself, never the last one.
export async function removePlatformAdmin(id: string, actorId: string): Promise<void> {
  if (id === actorId) throw new PlatformError("cannot_remove_self");
  const count = await db.user.count({ where: { role: "PLATFORM", status: "ACTIVE" } });
  if (count <= 1) throw new PlatformError("last_admin");
  const u = await db.user.findUnique({ where: { id }, select: { role: true } });
  if (!u || u.role !== "PLATFORM") throw new PlatformError("not_found");
  await db.user.delete({ where: { id } });
  await revokeTickets({ userIds: [id] }, "user_disabled");
}

/**
 * Ends an operator's sign-ins. On your own row the sign-in you are using is kept
 * ("Other sessions ended"); ending it would sign you out mid-click and leave the
 * console answering 404 to a request it had just accepted.
 */
export async function endPlatformAdminSessions(id: string, keepSessionId?: string | null): Promise<number> {
  const u = await db.user.findUnique({ where: { id }, select: { role: true } });
  if (!u || u.role !== "PLATFORM") throw new PlatformError("not_found");
  const where = keepSessionId ? { userId: id, id: { not: keepSessionId } } : { userId: id };
  const rows = await db.session.findMany({ where, select: { tokenHash: true } });
  const n = (await db.session.deleteMany({ where })).count;
  if (keepSessionId) {
    if (rows.length) await revokeTickets({ tokenHashes: rows.map((r) => r.tokenHash) }, "session_ended");
  } else {
    await revokeTickets({ userIds: [id] }, "session_ended");
  }
  return n;
}

async function pendingPlatformInvite(id: string) {
  const inv = await db.invite.findUnique({ where: { id }, select: { id: true, email: true, name: true, role: true, usedAt: true } });
  if (!inv || inv.role !== "PLATFORM") throw new PlatformError("not_found");
  if (inv.usedAt) throw new PlatformError("already_used");
  return inv;
}

/** Revokes an open operator invite. Only a still-pending PLATFORM invite; atomic against a concurrent accept. */
export async function revokePlatformInvite(id: string): Promise<{ email: string }> {
  const inv = await pendingPlatformInvite(id);
  const { count } = await db.invite.deleteMany({ where: { id, role: "PLATFORM", usedAt: null } });
  if (count === 0) throw new PlatformError("already_used");
  return { email: inv.email };
}

/**
 * A new link for an open operator invite. Invite tokens are stored hashed, so the
 * old link cannot be shown again; the old invite is consumed first (atomically,
 * so one accepted in the meantime is never replaced) and a fresh one minted for
 * the same person. The previous link stops working.
 */
export async function reissuePlatformInvite(id: string): Promise<{ id: string; email: string; inviteUrl: string }> {
  const inv = await pendingPlatformInvite(id);
  const { count } = await db.invite.deleteMany({ where: { id, role: "PLATFORM", usedAt: null } });
  if (count === 0) throw new PlatformError("already_used");
  const { id: newId, token } = await createInvite({ email: inv.email, name: inv.name, role: "PLATFORM", createdById: null });
  const domain = consoleDomain();
  return { id: newId, email: inv.email, inviteUrl: domain ? `https://platform.${domain}/invite/${token}` : `/invite/${token}` };
}

/** Active operators, and how many of them have no passkey registered (the Operators check). */
export async function operatorSummary(): Promise<{ active: number; withoutPasskey: number }> {
  const rows = await db.user.findMany({ where: { role: "PLATFORM", status: "ACTIVE" }, select: { _count: { select: { passkeys: true } } } });
  return { active: rows.length, withoutPasskey: rows.filter((r) => r._count.passkeys === 0).length };
}
