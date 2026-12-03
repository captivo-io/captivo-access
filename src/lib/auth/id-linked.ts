/**
 * One identity centre: who signs in through Captivo ID and who keeps a local
 * passkey. PURE: the routes read the facts and act on the answer.
 *
 * A user is LINKED TO CAPTIVO ID when both hold:
 *
 *  1. The workspace is linked: it belongs to a Captivo organisation
 *     (Tenant.captivoOrgId) and Captivo ID is the provider its console signs
 *     in with right now. A workspace that configured its own OIDC provider has
 *     no "Sign in with Captivo" button, so nobody there may lose a passkey to
 *     this rule. Self-hosted Access has no organisation and is never linked.
 *     The platform console (PLATFORM_TENANT_ID) belongs to no organisation, so
 *     its operators keep their passkeys: they are the last way into the
 *     platform when Captivo ID itself is down.
 *  2. The user has a Captivo identity: the centre reported their organisation
 *     role (User.centerRole, set at sign-in and by the membership push), or
 *     they signed in through Captivo ID at least once (User.captivoSub, set at
 *     every Captivo ID sign-in). A vendor invited here who never used a
 *     Captivo account has neither and stays local.
 *
 * A linked user cannot sign in with a local passkey or recovery app. The one
 * exception is the EMERGENCY PASSKEY: a workspace owner (centerRole OWNER)
 * may turn on at most two of their passkeys for when Captivo ID is
 * unreachable. Off by default; turning one on needs a fresh Captivo ID sign-in
 * (prompt=login, auth_time checked); every use is audited and mailed to the
 * owners, and the session it opens is marked and lives at most an hour.
 */
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";

/** At most this many emergency passkeys per owner. */
export const EMERGENCY_PASSKEY_MAX = 2;
/** An emergency sign-in lives at most this long, whatever the session policy says. */
export const EMERGENCY_SESSION_MS = 60 * 60 * 1000;
/** A fresh Captivo ID sign-in is good for turning on an emergency passkey this long. */
export const REAUTH_WINDOW_MS = 10 * 60 * 1000;
/** The provider's auth_time may be at most this old when a fresh sign-in was asked for. */
export const REAUTH_MAX_AGE_MS = 5 * 60 * 1000;

export interface WorkspaceFacts {
  tenantId: string;
  captivoOrgId: string | null;
  /** The console's current provider is Captivo ID (getOidcConfig().isPlatform && enabled). */
  providerIsCaptivoId: boolean;
}

export function workspaceLinked(w: WorkspaceFacts): boolean {
  return w.tenantId !== PLATFORM_TENANT_ID && !!w.captivoOrgId && w.providerIsCaptivoId;
}

export interface UserLinkFacts {
  role: string;
  centerRole: string | null;
  captivoSub: string | null;
}

export function userHasCaptivoIdentity(u: UserLinkFacts): boolean {
  return u.role !== "PLATFORM" && (!!u.centerRole || !!u.captivoSub);
}

export function userLinked(linkedWorkspace: boolean, u: UserLinkFacts): boolean {
  return linkedWorkspace && userHasCaptivoIdentity(u);
}

export function isWorkspaceOwner(u: { centerRole: string | null }): boolean {
  return u.centerRole === "OWNER";
}

export type PasskeyVerdict = "allow" | "emergency" | "refuse";

/** What a verified local passkey may do for this user on this workspace. */
export function localPasskeyVerdict(linked: boolean, u: { centerRole: string | null }, passkey: { emergency: boolean }): PasskeyVerdict {
  if (!linked) return "allow";
  // Checked at use, not only when it was turned on: an owner demoted at the
  // centre keeps the flag on the row but no longer gets in with it.
  if (passkey.emergency && isWorkspaceOwner(u)) return "emergency";
  return "refuse";
}

/** The session's fresh Captivo ID sign-in still counts for a sensitive change. */
export function reauthFresh(s: { idp: string | null; reauthAt: Date | null }, now: Date): boolean {
  if (s.idp !== "captivo_id" || !s.reauthAt) return false;
  const age = now.getTime() - s.reauthAt.getTime();
  return age >= -60_000 && age <= REAUTH_WINDOW_MS;
}

/**
 * The provider's `auth_time` (seconds) as the moment of a fresh sign-in, or
 * null when it is missing, in the future or older than REAUTH_MAX_AGE_MS.
 */
export function freshAuthTime(authTime: unknown, now: Date): Date | null {
  if (typeof authTime !== "number" || !Number.isFinite(authTime)) return null;
  const at = authTime * 1000;
  const age = now.getTime() - at;
  if (age < -60_000 || age > REAUTH_MAX_AGE_MS) return null;
  return new Date(at);
}

/** The session lifetime for a sign-in: an emergency one is capped at an hour. */
export function sessionLifetimeMs(policyTtlMs: number, emergency: boolean): number {
  return emergency ? Math.min(policyTtlMs, EMERGENCY_SESSION_MS) : policyTtlMs;
}

/** "Captivo ID" or "Local (passkey)", the Users page's badge. */
export type AccountKind = "captivo" | "local";

export function accountKind(linkedWorkspace: boolean, u: UserLinkFacts): AccountKind {
  return userLinked(linkedWorkspace, u) ? "captivo" : "local";
}
