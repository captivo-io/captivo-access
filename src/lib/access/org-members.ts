import { db } from "@/lib/db";
import { currentTenantId } from "@/lib/tenant/context";
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";
import { assertWithinLimit, LimitError } from "@/lib/tenant/envelope";
import { fetchOrgMembers, type CenterOrgMember } from "@/lib/auth/captivo-id-client";
import { accessRoleForGrant } from "@/lib/auth/oidc";
import { centerRoleOf } from "@/lib/auth/center-role";

/**
 * Granting access to a Captivo organisation member before their first sign-in.
 *
 * Until now an organisation member had no user here until they first used
 * "Sign in with Captivo" (the callback's fourth branch), so an admin who had
 * just invited someone at Captivo ID had to wait for that sign-in before a
 * grant could be made. Now the grant dialog also lists the organisation's
 * people from the centre (Captivo ID's /api/org-members) who are not users
 * here yet, and choosing one creates their user at once, exactly as their
 * first sign-in would have: the organisation's role mapped the same way
 * (Owner and Admin → Admin, Member → Staff), `centerRole` set so the centre
 * keeps governing it, no local sign-in of any kind.
 *
 * At the first sign-in the callback finds the user by e-mail and applies the
 * centre's word as for anyone else. A member removed at the centre, or an
 * invitation withdrawn or declined there, is pushed here (role null) and the
 * user is disabled, so their grants open nothing.
 *
 * The dialog names such a person by an id that is not a user id yet:
 * `org:` and the e-mail. Only the server turns it into a user, after asking
 * the centre again: the browser's list is never trusted.
 */

export const ORG_MEMBER_PREFIX = "org:";

export function orgMemberPickId(email: string): string {
  return `${ORG_MEMBER_PREFIX}${email.toLowerCase()}`;
}

export function emailOfPickId(id: string): string | null {
  if (!id.startsWith(ORG_MEMBER_PREFIX)) return null;
  const email = id.slice(ORG_MEMBER_PREFIX.length).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/** The pick-list row for someone who is not a user here yet. */
export interface OrgMemberPick {
  id: string;
  name: string;
  email: string;
  role: "ADMIN" | "STAFF";
  company: null;
  /** Shown in the dialog in place of a user status. */
  status: "NOT_SIGNED_IN" | "INVITED";
}

/** The centre's people, minus those who already have a user here (any status). */
export function toPicks(members: CenterOrgMember[], existingEmails: Iterable<string>): OrgMemberPick[] {
  const have = new Set([...existingEmails].map((e) => e.toLowerCase()));
  return members
    .filter((m) => !have.has(m.email))
    .map((m) => ({
      id: orgMemberPickId(m.email),
      name: m.name ?? m.email.split("@")[0]!,
      email: m.email,
      role: accessRoleForGrant(m.role),
      company: null,
      status: m.status === "invited" ? "INVITED" : "NOT_SIGNED_IN",
    }));
}

/** The workspace's Captivo organisation, or null (platform host, self-hosted, not linked). */
async function tenantOrganisation(): Promise<string | null> {
  const tenantId = currentTenantId();
  if (tenantId === PLATFORM_TENANT_ID) return null;
  const t = await db.tenant.findUnique({ where: { id: tenantId }, select: { captivoOrgId: true } }).catch(() => null);
  return t?.captivoOrgId ?? null;
}

/** For the grant dialog: the organisation's people with no user here yet. Empty when the centre cannot be asked. */
export async function orgMembersWithoutUser(existingEmails: Iterable<string>): Promise<OrgMemberPick[]> {
  const org = await tenantOrganisation();
  if (!org) return [];
  const members = await fetchOrgMembers(org);
  return members ? toPicks(members, existingEmails) : [];
}

export type ProvisionResult =
  | { ok: true; userId: string; created: boolean }
  | { ok: false; error: "invalid_user" | "centre_unavailable" | "user_limit" };

/**
 * Create the user for an organisation member picked in the dialog, after the
 * centre confirms them again. An existing user with that e-mail is returned
 * as it is (a second click, or a sign-in in between).
 */
export async function provisionOrgMember(email: string): Promise<ProvisionResult> {
  const existing = await db.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true } });
  if (existing) return { ok: true, userId: existing.id, created: false };
  const org = await tenantOrganisation();
  if (!org) return { ok: false, error: "invalid_user" };
  const members = await fetchOrgMembers(org, email);
  if (members === null) return { ok: false, error: "centre_unavailable" };
  const m = members.find((x) => x.email === email);
  if (!m) return { ok: false, error: "invalid_user" };
  try {
    await assertWithinLimit("maxUsers", await db.user.count());
  } catch (e) {
    if (e instanceof LimitError) return { ok: false, error: "user_limit" };
    throw e;
  }
  try {
    const user = await db.user.create({
      data: {
        email: m.email,
        name: m.name ?? m.email.split("@")[0]!,
        role: accessRoleForGrant(m.role),
        centerRole: centerRoleOf(m.role),
        status: "ACTIVE",
      },
      select: { id: true },
    });
    return { ok: true, userId: user.id, created: true };
  } catch {
    // Created meanwhile (the person signed in, or a second request).
    const again = await db.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true } });
    return again ? { ok: true, userId: again.id, created: false } : { ok: false, error: "invalid_user" };
  }
}
