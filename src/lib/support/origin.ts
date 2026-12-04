import { base } from "@/lib/db";

/**
 * A support session's tie to the platform operator who opened it.
 *
 * Support access (lib/support/session.ts) opens a session for the
 * workspace's support user, at most an hour long. Before 2.96.0 that row had
 * no link to the operator: signing out on the platform console, or being
 * disabled at Captivo ID, left it running for the rest of the hour. Now the
 * handoff records the operator's own console sign-in (a Session in the
 * platform workspace), the support session carries it (`supportOriginId`),
 * and it is valid only while that sign-in is.
 *
 * The platform workspace's rows are invisible from a customer's workspace
 * (RLS), so the question goes to a SECURITY DEFINER function
 * (prisma/rls/bootstrap.sql `platform_sign_in_live`) that answers yes or no
 * about one row: it exists in the platform workspace, has not expired or sat
 * idle past the platform's policy, is not an app sign-in, and its user is an
 * active platform operator.
 */

/** The workspace's support user: a support session is any session of this account. */
export const SUPPORT_USER_EMAIL = "platform-support@captivo.local";

export function isSupportSession(s: { supportOriginId?: string | null; user?: { email?: string | null } | null }): boolean {
  return !!s.supportOriginId || (s.user?.email ?? "").toLowerCase() === SUPPORT_USER_EMAIL;
}

/** Whether the operator's sign-in that opened a support session is still live. No origin (a session from before 2.96.0) is not. A failure is not either. */
export async function supportOriginLive(originId: string | null | undefined): Promise<boolean> {
  if (!originId) return false;
  try {
    const rows = await base.$queryRawUnsafe<{ live: boolean | null }[]>("SELECT platform_sign_in_live($1) AS live", originId);
    return rows[0]?.live === true;
  } catch (e) {
    console.warn(`[support] origin check failed; ending the support session: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}
