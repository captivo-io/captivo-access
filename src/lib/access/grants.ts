import { isDeepStrictEqual } from "node:util";
import { Prisma } from "@/generated/prisma/client";
import type { Role } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { siteRoutingSelect } from "@/lib/connector/route";
import type { Schedule } from "@/lib/access/schedule";
import { classifyGrant } from "@/lib/access/evaluate";
import { recordAdminAction } from "@/lib/audit/admin";
import { grantTicketData, type GrantTicket } from "@/lib/ticketing/system";
import { approvalStep } from "@/lib/access/two-approvals";
import { can } from "@/lib/auth/roles";

export async function createGrant(input: {
  userId: string;
  siteId: string;
  startsAt: Date | null;
  endsAt: Date | null;
  note: string | null;
  createdById: string;
  schedule: Schedule | null;
  ticket?: GrantTicket | null;
  /** May this person check the resource's password out? Off unless asked for. */
  passwordCheckout?: boolean;
  checkoutMinutes?: number | null;
  /** The resource needs two approvals: the grant waits, with its giver's yes as the first. */
  twoApprovals?: boolean;
}): Promise<{ id: string }> {
  // Giving oneself access is not an approval.
  const first = input.twoApprovals && input.createdById !== input.userId;
  const g = await db.accessGrant.create({
    data: {
      userId: input.userId,
      siteId: input.siteId,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      note: input.note,
      requiresApproval: input.twoApprovals === true,
      ...(first ? { firstApprovedAt: new Date(), firstApprovedById: input.createdById } : {}),
      status: "ACTIVE",
      createdById: input.createdById,
      ...(input.schedule ? { schedule: input.schedule as object } : {}),
      ...grantTicketData(input.ticket ?? null),
      checkoutDenied: input.passwordCheckout !== true,
      checkoutMinutes: input.passwordCheckout === true ? input.checkoutMinutes ?? null : null,
    },
  });
  return { id: g.id };
}

export async function listGrants() {
  return db.accessGrant.findMany({
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      status: true,
      requiresApproval: true,
      approvedAt: true,
      schedule: true,
      note: true,
      denyReason: true,
      createdAt: true,
      user: { select: { name: true, email: true } },
      site: { select: { name: true, hostname: true } },
    },
  });
}

export async function revokeGrant(id: string, by?: { userId?: string | null; reason?: string | null }): Promise<boolean> {
  const r = await db.accessGrant.updateMany({
    where: { id },
    data: { status: "REVOKED", revokedAt: new Date(), revokedById: by?.userId ?? null, revokeReason: by?.reason ?? null },
  });
  if (r.count > 0) await revokeMoreTime(id, by);
  return r.count > 0;
}

interface RevokedBy { userId?: string | null; reason?: string | null }

/**
 * Revoking access somebody still has also takes the time asked for, or already
 * given, after it: otherwise the person would be back in when it starts.
 */
export async function revokeMoreTime(id: string, by?: RevokedBy): Promise<void> {
  const g = await db.accessGrant.findUnique({ where: { id }, select: { endsAt: true } });
  if (g?.endsAt && g.endsAt > new Date()) await revokeFollowing([id], by);
}

/** The same where somebody moved the end of access to an earlier time: it is meant to be over then. */
export async function endMovedEarlier(id: string, before: Date | null, after: Date | null | undefined, by?: RevokedBy): Promise<void> {
  if (after && before && after < before) await revokeFollowing([id], { reason: "extended_grant_shortened", ...by });
}

/**
 * The hours of access were changed: extra time that was given with the same
 * hours gets the new ones. Hours an admin set on the extra time itself stay.
 */
export async function hoursChanged(id: string, before: unknown, after: Schedule | null, by?: RevokedBy): Promise<number> {
  if (isDeepStrictEqual(before ?? null, after)) return 0;
  const who = by?.userId ? await db.user.findUnique({ where: { id: by.userId }, select: { email: true } }) : null;
  const seen = new Set([id]);
  let done = 0;
  for (let from = [id]; from.length > 0; ) {
    const later = await db.accessGrant.findMany({
      where: { extendsId: { in: from }, status: "ACTIVE" },
      select: { id: true, schedule: true, user: { select: { email: true } }, site: { select: { name: true } } },
    });
    from = [];
    for (const x of later) {
      if (seen.has(x.id) || !isDeepStrictEqual(x.schedule ?? null, before ?? null)) continue;
      seen.add(x.id);
      const r = await db.accessGrant.updateMany({ where: { id: x.id, status: "ACTIVE" }, data: { schedule: after ? (after as object) : Prisma.DbNull } });
      if (r.count === 0) continue;
      done++;
      from.push(x.id);
      await recordAdminAction({
        actor: { id: by?.userId ?? "system", email: who?.email ?? null }, action: "grant.update", targetType: "grant", targetId: x.id,
        summary: `The extra time of ${x.user.email} on ${x.site.name} got the new hours of the access it follows`, metadata: { schedule: after },
      });
    }
  }
  return done;
}

/**
 * Revokes the extra time that follows these grants, and what follows that.
 * Returns how many. A ticket that closed or moved says nothing about time given
 * for another ticket.
 */
export async function revokeFollowing(ids: string[], by?: RevokedBy): Promise<number> {
  const now = new Date();
  const who = by?.userId ? await db.user.findUnique({ where: { id: by.userId }, select: { email: true } }) : null;
  let done = 0;
  const seen = new Set(ids);
  for (let from = ids; from.length > 0; ) {
    const later = await db.accessGrant.findMany({
      where: { extendsId: { in: from }, status: "ACTIVE", ...(by?.reason?.startsWith("ticket:") ? { ticketRef: null } : {}) },
      select: { id: true, extendsId: true, user: { select: { email: true } }, site: { select: { name: true } } },
    });
    from = [];
    for (const x of later) {
      if (seen.has(x.id)) continue;
      seen.add(x.id);
      const r = await db.accessGrant.updateMany({
        where: { id: x.id, status: "ACTIVE" },
        data: { status: "REVOKED", revokedAt: now, revokedById: by?.userId ?? null, revokeReason: by?.reason ?? "extended_grant_revoked" },
      });
      if (r.count === 0) continue;
      done++;
      from.push(x.id);
      await recordAdminAction({
        actor: { id: by?.userId ?? "system", email: who?.email ?? null }, action: "grant.revoke", targetType: "grant", targetId: x.id,
        summary: `Revoked the extra time of ${x.user.email} on ${x.site.name}, with the access it follows`, metadata: { extends: x.extendsId },
      });
    }
  }
  return done;
}

export async function listUserGrants(userId: string) {
  return db.accessGrant.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      status: true,
      requiresApproval: true,
      approvedAt: true,
      schedule: true,
      denyReason: true,
      checkoutDenied: true,
      // The tile fields (icon, colour, logo, and the address the automatic icon reads)
      // stay on the server: callers map out only what they show.
      site: { select: { id: true, name: true, description: true, hostname: true, recordSessions: true, nativeRdp: true, nativeSsh: true, requireModerator: true, passwordCheckout: true, logoType: true, accessMode: true, ticketMode: true, twoApprovals: true, upstreamUrl: true, iconName: true, iconColor: true, logoBg: true, ...siteRoutingSelect, vaultCredential: { select: { guacParams: true, targetHost: true, targetPort: true, protocol: true, secretKind: true, secretSource: true, sealedTo: true } } } },
    },
  });
}

// A vendor's self-service access request: a grant that requires approval and is not yet
// approved (classifyGrant → pending_approval → denied until an admin approves).
export async function createAccessRequest(input: {
  userId: string;
  siteId: string;
  startsAt: Date | null;
  endsAt: Date | null;
  note: string;
  schedule: Schedule | null;
  ticket?: GrantTicket | null;
  /** Approved already, by an approved ticket on a resource that takes one as approval. */
  approvedByTicket?: boolean;
  /** The grant this asks more time for, with the end the person saw. */
  extend?: { id: string; endsAt: Date } | null;
}): Promise<{ ok: true; id: string } | { ok: false; reason: "request_pending" | "cannot_extend" }> {
  return db.$transaction(async (tx) => {
    // Two requests at the same moment would both find nothing below.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`access-request:${input.userId}:${input.siteId}`}, 0))`;
    if (input.extend) {
      // The ticket system was asked meanwhile. The row is held until this one is
      // written: whoever revokes the access then finds the extra time too.
      const { id, endsAt } = input.extend;
      await tx.$queryRaw`SELECT id FROM "AccessGrant" WHERE id = ${id} FOR UPDATE`;
      const still = await tx.accessGrant.count({ where: { id, userId: input.userId, siteId: input.siteId, status: "ACTIVE", endsAt } });
      const longer = await tx.accessGrant.count({ where: { id: { not: id }, userId: input.userId, siteId: input.siteId, status: "ACTIVE", NOT: { requiresApproval: true, approvedAt: null }, OR: [{ endsAt: null }, { endsAt: { gt: endsAt } }] } });
      if (still === 0 || longer > 0) return { ok: false as const, reason: "cannot_extend" as const };
    }
    // One pending request per (user, site) at a time.
    const existing = await tx.accessGrant.findFirst({
      where: {
        userId: input.userId,
        siteId: input.siteId,
        status: "ACTIVE",
        requiresApproval: true,
        approvedAt: null,
      },
      select: { id: true },
    });
    if (existing) return { ok: false as const, reason: "request_pending" as const };

    const g = await tx.accessGrant.create({
      data: {
        userId: input.userId,
        siteId: input.siteId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        note: input.note,
        requiresApproval: true,
        status: "ACTIVE",
        // A request never carries the password; an admin may allow it on the grant afterwards.
        checkoutDenied: true,
        approvedAt: input.approvedByTicket ? new Date() : null,
        createdById: input.userId,
        extendsId: input.extend?.id ?? null,
        ...(input.schedule ? { schedule: input.schedule as object } : {}),
        ...grantTicketData(input.ticket ?? null),
      },
    });
    return { ok: true as const, id: g.id };
  });
}

// Sites the user can still request: everything EXCEPT sites they already hold (or
// are getting) access to — an active/upcoming/pending/off-hours grant hides the
// site so they can't request a duplicate. Only revoked/denied/expired grants free
// the site to be requested again.
export async function listSitesForRequest(userId: string): Promise<{ id: string; name: string; hostname: string | null; accessMode: string; ticketMode: string | null; twoApprovals: boolean }[]> {
  const [all, grants] = await Promise.all([
    db.site.findMany({ select: { id: true, name: true, hostname: true, accessMode: true, ticketMode: true, twoApprovals: true }, orderBy: { name: "asc" } }),
    listUserGrants(userId),
  ]);
  const now = new Date();
  const done = new Set(["revoked", "denied", "expired"]);
  const held = new Set(grants.filter((g) => !done.has(classifyGrant(g, now))).map((g) => g.site.id));
  return all.filter((s) => !held.has(s.id));
}

const PENDING_WHERE = { status: "ACTIVE", requiresApproval: true, approvedAt: null } as const;

export async function listPendingGrants() {
  return db.accessGrant.findMany({
    where: PENDING_WHERE,
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      note: true,
      createdAt: true,
      schedule: true,
      ticketRef: true,
      ticket: true,
      ticketVerified: true,
      extendsId: true,
      userId: true,
      createdById: true,
      firstApprovedAt: true,
      firstApprovedById: true,
      firstApprovedBy: { select: { name: true, email: true, role: true, status: true } },
      user: { select: { name: true, email: true } },
      site: { select: { name: true, hostname: true, twoApprovals: true } },
    },
  });
}

/** Does the first approver's yes still count? Not once they are switched off or may no longer approve. */
export function firstStands(by: { role: Role; status: string } | null): boolean {
  return !!by && by.status === "ACTIVE" && can(by.role, "approve_grants");
}

/** What `viewerId` may do with a pending grant of a resource that needs two approvals; null for any other resource. */
export function twoApprovalState(
  g: { userId: string; firstApprovedById: string | null; firstApprovedBy: { name: string; email: string; role: Role; status: string } | null; site: { twoApprovals: boolean } },
  viewerId: string,
): { first: string | null; canApprove: boolean; why: string | null } | null {
  if (!g.site.twoApprovals) return null;
  const stands = firstStands(g.firstApprovedBy);
  const step = approvalStep({ twoApprovals: true, userId: g.userId, firstApprovedById: g.firstApprovedById, firstStands: stands }, viewerId);
  return {
    first: stands ? g.firstApprovedBy!.name || g.firstApprovedBy!.email : null,
    canApprove: step === "first" || step === "approve",
    why: step === "second_person" ? "Waiting for a second person" : step === "own_request" ? "Two others decide" : null,
  };
}

export async function countPendingGrants(): Promise<number> {
  return db.accessGrant.count({ where: PENDING_WHERE });
}

export type DecideResult = "ok" | "first" | "second_person" | "own_request" | "not_pending";

// Approve or deny a pending request. Conditional on the grant still being as it was read, so a
// double-decide (or two admins racing) is a no-op the caller reads as "not pending". On a
// resource with two approvals the first yes is kept and the grant goes on waiting; one no ends it.
export async function decideGrant(
  id: string,
  decision: "approve" | "deny",
  adminId: string,
  reason?: string | null,
): Promise<DecideResult> {
  if (decision === "deny") {
    const res = await db.accessGrant.updateMany({
      where: { id, ...PENDING_WHERE },
      data: { status: "DENIED", approvedAt: new Date(), approvedById: adminId, denyReason: reason ?? null },
    });
    return res.count ? "ok" : "not_pending";
  }
  // Somebody else's yes, or a change of the switch, in between: look again.
  for (let i = 0; i < 3; i++) {
    const g = await db.accessGrant.findFirst({
      where: { id, ...PENDING_WHERE },
      select: { userId: true, firstApprovedById: true, firstApprovedAt: true, firstApprovedBy: { select: { role: true, status: true } }, site: { select: { twoApprovals: true } } },
    });
    if (!g) return "not_pending";
    const step = approvalStep({ twoApprovals: g.site.twoApprovals, userId: g.userId, firstApprovedById: g.firstApprovedById, firstStands: firstStands(g.firstApprovedBy) }, adminId);
    if (step === "own_request" || step === "second_person") return step;
    const now = new Date();
    const res = await db.accessGrant.updateMany({
      where: { id, ...PENDING_WHERE, firstApprovedById: g.firstApprovedById, firstApprovedAt: g.firstApprovedAt, site: { twoApprovals: g.site.twoApprovals } },
      data: step === "first" ? { firstApprovedAt: now, firstApprovedById: adminId } : { approvedAt: now, approvedById: adminId },
    });
    if (res.count) return step === "first" ? "first" : "ok";
  }
  return "not_pending";
}

export async function listUserRequests(userId: string) {
  return db.accessGrant.findMany({
    // Access an admin gave that waits for its second approval is not the person's request.
    where: { userId, requiresApproval: true, OR: [{ createdById: userId }, { createdById: null }] },
    orderBy: { createdAt: "desc" },
    select: {
      id: true, createdAt: true, startsAt: true, endsAt: true,
      status: true, approvedAt: true, approvedById: true, denyReason: true, note: true, schedule: true, firstApprovedAt: true,
      ticketRef: true, ticket: true, ticketVerified: true, revokeReason: true,
      site: { select: { name: true, hostname: true, accessMode: true, twoApprovals: true } },
    },
  });
}
