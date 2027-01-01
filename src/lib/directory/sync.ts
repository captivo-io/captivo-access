import { SUPPORT_USER_EMAIL } from "@/lib/support/session";
import { db } from "@/lib/db";
import { revokeFollowing } from "@/lib/access/grants";
import type { Role } from "@/generated/prisma/enums";
import { listDirectories, type DirectoryView } from "@/lib/directory/config";
import { directoryResolveTimeoutMs, resolveDirectoryUser } from "@/lib/connector/dataplane";
import { listGroupMappingsLite } from "@/lib/directory/mappings";
import { computeReconcile, planGrantChanges, type ReconcileDecision } from "@/lib/directory/reconcile";
import { directorySyncThrottleMs, shouldSkipSync } from "@/lib/directory/sync-throttle";
import { callDirectory } from "@/lib/directory/route";
import { resolveUserDirectory, type Lookup, type Resolution } from "@/lib/directory/resolve";
import { appendAuditEvents } from "@/lib/audit/append";
import { revokeTickets } from "@/lib/gateway/ticket-revoke";

export interface DirectoryUser {
  id: string;
  email: string;
  role: Role;
  directoryManaged: boolean;
}

/**
 * Looks one email up in one directory, through its connectors with failover,
 * within `deadline` (epoch ms). Never throws: a failure is { error }.
 */
export async function lookupInDirectory(dir: DirectoryView, email: string, deadline: number): Promise<Lookup> {
  const { result } = await callDirectory(
    dir,
    (base, remainingMs) => resolveDirectoryUser({ ...base, email, userAttribute: dir.userAttribute }, { timeoutMs: remainingMs }),
    (error) => ({ found: false, error }),
    { deadline },
  );
  return result;
}

// syncUserAtLogin reconciles a just-authenticated user against the group
// membership of the directory they belong to. It is called BEFORE a session
// is issued. Returns { deprovisioned: true } to reject the login. Fail-open on
// ANY doubt: deprovisioning happens only when every enabled directory answered
// that the user is not there (or the user's directory found them in no mapped
// group); a directory that could not be asked never counts as "absent".
export async function syncUserAtLogin(user: DirectoryUser): Promise<{ deprovisioned: boolean }> {
  // The Captivo Support account is marked directory-managed so it reads as
  // managed, but no directory knows it: reconciling it would read "absent" and
  // delete it. It never signs in through here today; this keeps it that way.
  if (user.email === SUPPORT_USER_EMAIL) return { deprovisioned: false };
  const all = await listDirectories();
  // Enabled but unusable directories still count: they make "absent" impossible.
  const enabled = all.filter((d) => d.enabled);
  if (enabled.length === 0) return { deprovisioned: false };

  const u = await db.user.findUnique({ where: { id: user.id }, select: { directoryLastVerifiedAt: true, directoryId: true } }).catch(() => null);
  // Throttle: skip the (potentially slow) LDAP resolve if this user was verified
  // against the directory recently -- keeps most logins fast without losing enforcement.
  const throttleMs = directorySyncThrottleMs();
  if (throttleMs > 0 && shouldSkipSync(u?.directoryLastVerifiedAt, Date.now(), throttleMs)) return { deprovisioned: false };

  // One budget for the whole chain, so several directories never stretch a
  // sign-in beyond what one used to take.
  const deadline = Date.now() + directoryResolveTimeoutMs();
  let r: Resolution;
  try {
    r = await resolveUserDirectory({ email: user.email, directoryId: u?.directoryId ?? null }, enabled, (d) => lookupInDirectory(all.find((x) => x.id === d.id)!, user.email, deadline));
  } catch (err) {
    console.warn("[directory/sync] resolve threw, failing open:", err);
    return { deprovisioned: false };
  }
  const name = (id: string) => all.find((d) => d.id === id)?.name ?? id;

  switch (r.kind) {
    case "none":
      return { deprovisioned: false };
    case "unknown": {
      console.warn(`[directory/sync] could not decide for ${user.id}, failing open: ${r.reason}`);
      // A directory said "not here" but another could not be asked: a
      // deprovision was withheld. Say so, once per sign-in that hits it.
      if (user.directoryManaged && r.absent.length > 0 && r.errored.length > 0) {
        await auditDirectory(user, "ALLOW", "directory.unresolved", `not deprovisioned: ${r.reason}`);
      }
      return { deprovisioned: false };
    }
    case "ambiguous": {
      const names = r.directoryIds.map(name).join(", ");
      await auditDirectory(user, "ALLOW", "directory.ambiguous", `found in ${names}; nothing changed. Pin the user's directory on the People page or set email domains.`);
      await notifyAmbiguous(user.email, names);
      return { deprovisioned: false };
    }
    case "absent": {
      if (user.directoryManaged) {
        await deprovisionUser(user, `not found in any directory (${r.checked.map(name).join(", ")})`);
        return { deprovisioned: true };
      }
      await stampVerified(user.id);
      return { deprovisioned: false };
    }
    case "found": {
      const dir = all.find((d) => d.id === r.directoryId)!;
      const mappings = await listGroupMappingsLite(dir.id);
      const decision = computeReconcile(r.lookup.memberOf ?? [], mappings, { directoryManaged: user.directoryManaged });
      if (decision.deprovision) {
        await deprovisionUser(user, `removed from all mapped groups of ${dir.name}`);
        return { deprovisioned: true };
      }
      // No mapping matched and the user is local (not directory-managed) → leave
      // alone, but stamp the verify time so the throttle can skip the next logins.
      if (decision.role === null && decision.grantSiteIds.length === 0) {
        await stampVerified(user.id);
        return { deprovisioned: false };
      }
      await provisionUser(user, decision, dir, u?.directoryId ?? null);
      return { deprovisioned: false };
    }
  }
}

async function stampVerified(userId: string): Promise<void> {
  await db.user.update({ where: { id: userId }, data: { directoryLastVerifiedAt: new Date() } }).catch(() => {});
}

async function provisionUser(user: DirectoryUser, decision: ReconcileDecision, dir: DirectoryView, prevDirectoryId: string | null): Promise<void> {
  const current = await db.accessGrant.findMany({
    where: { userId: user.id, status: "ACTIVE", directoryManaged: true },
    select: { id: true, siteId: true },
  });
  const { toCreateSiteIds, toRevokeSiteIds } = planGrantChanges(
    current.map((g) => g.siteId),
    decision.grantSiteIds,
  );

  const roleChanged = decision.role !== null && decision.role !== user.role;
  const userData: { directoryManaged: boolean; directoryLastVerifiedAt: Date; directoryId: string; role?: Role } = {
    directoryManaged: true,
    directoryLastVerifiedAt: new Date(),
    directoryId: dir.id,
  };
  if (roleChanged && decision.role) userData.role = decision.role;

  await db.$transaction([
    db.user.update({ where: { id: user.id }, data: userData }),
    ...toCreateSiteIds.map((siteId) =>
      db.accessGrant.create({
        data: {
          userId: user.id,
          siteId,
          status: "ACTIVE",
          requiresApproval: false,
          directoryManaged: true,
          checkoutDenied: true,
          note: `Provisioned from a group in ${dir.name}`,
        },
      }),
    ),
    ...(toRevokeSiteIds.length
      ? [
          db.accessGrant.updateMany({
            where: { userId: user.id, status: "ACTIVE", directoryManaged: true, siteId: { in: toRevokeSiteIds } },
            data: { status: "REVOKED" },
          }),
        ]
      : []),
  ]);

  const lost = current.filter((g) => toRevokeSiteIds.includes(g.siteId)).map((g) => g.id);
  if (lost.length) await revokeFollowing(lost, { reason: "directory_group" });

  if (prevDirectoryId !== dir.id) {
    await auditDirectory(user, "ALLOW", prevDirectoryId ? "directory.move" : "directory.bind", prevDirectoryId ? `moved to ${dir.name}` : `bound to ${dir.name}`);
  }
  // Only audit when something actually changed — reconcile runs every login and
  // is usually a no-op for a stable user.
  if (roleChanged || toCreateSiteIds.length || toRevokeSiteIds.length) {
    await auditDirectory(
      user,
      "ALLOW",
      "directory.provision",
      `${dir.name}: role=${decision.role ?? user.role}; +${toCreateSiteIds.length} grants, -${toRevokeSiteIds.length} grants`,
    );
  }
}

async function deprovisionUser(user: DirectoryUser, reason: string): Promise<void> {
  await db.$transaction([
    db.user.update({
      where: { id: user.id },
      data: { status: "DISABLED", directoryLastVerifiedAt: new Date() },
    }),
    db.accessGrant.updateMany({
      where: { userId: user.id, status: "ACTIVE" },
      data: { status: "REVOKED" },
    }),
  ]);
  await revokeTickets({ userIds: [user.id] }, "user_disabled");
  await auditDirectory(user, "DENY", "directory.deprovision", reason);
}

// The console bell, at most once a day per user: they keep signing in, the
// answer stays the same until an admin pins their directory.
async function notifyAmbiguous(email: string, names: string): Promise<void> {
  try {
    const since = new Date(Date.now() - 86_400_000);
    const seen = await db.notification.findFirst({ where: { type: "directory_ambiguous", siteName: email, createdAt: { gt: since } }, select: { id: true } });
    if (!seen) await db.notification.create({ data: { type: "directory_ambiguous", siteName: email, detail: `Found in ${names}. Pin the user's directory on the People page.` } });
  } catch {
    // Best-effort: the audit event above already records it.
  }
}

async function auditDirectory(
  user: DirectoryUser,
  decision: "ALLOW" | "DENY",
  path: string,
  reason: string,
): Promise<void> {
  try {
    await appendAuditEvents([
      {
        userId: user.id,
        host: "manager",
        method: "SYNC",
        path,
        status: 200,
        decision,
        reason,
      },
    ]);
  } catch (err) {
    console.error(`[directory/sync] audit append failed (${path}):`, err);
  }
}
