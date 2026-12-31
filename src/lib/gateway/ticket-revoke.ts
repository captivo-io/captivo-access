import { fetchWithTimeout } from "@/lib/net/fetch-timeout";

/**
 * Tickets for a user's own apps (an SSH command, a downloaded .rdp file) belong
 * to the sign-in they were asked from, and the data plane holds them
 * (dataplane/ticketauth.go). When a sign-in ends -- the user signs out, an admin
 * ends it, the user is disabled or removed -- this tells the data plane at once:
 * the matching tickets stop starting connections, and the sessions they started
 * are closed with the reason, as a policy end.
 *
 * The same message ends the browser sessions of the sign-in (a remote desktop
 * or isolated browser opened in the console, a web app's open socket): they
 * hold the sign-in's token, not its row id, so a sign-in is also named by its
 * Session.tokenHash. A user named by id ends theirs too.
 *
 * Deleting a resource names it here too: its live sessions are not listed in the
 * console any more, so nobody could end them there.
 *
 * Best effort: a sign-out never fails because the data plane is away. It does
 * not need to be told to be safe -- it checks a ticket's sign-in when the
 * ticket is used and every open session's every minute -- this only makes the
 * end immediate and lets the refusal say why.
 */

export type TicketRevokeReason = "signed_out" | "session_ended" | "user_disabled" | "resource_removed";

export type TicketSelector = {
  /** Every ticket of these users. */
  userIds?: string[];
  /** The tickets of these sign-ins: Session ids, or an agent's ApiToken id. */
  signInIds?: string[];
  /** The same console sign-ins by Session.tokenHash (sha256 hex of the token, never the token). */
  tokenHashes?: string[];
  /** Every ticket and open session of these resources, which were deleted. */
  siteIds?: string[];
  /** Every ticket of a workspace. */
  tenantId?: string;
};

const REVOKE_TIMEOUT_MS = 3_000;

export async function revokeTickets(sel: TicketSelector, reason: TicketRevokeReason): Promise<void> {
  const secret = process.env.DATAPLANE_SECRET;
  const body = {
    userIds: (sel.userIds ?? []).filter(Boolean),
    signInIds: (sel.signInIds ?? []).filter(Boolean),
    ...(sel.tokenHashes?.filter(Boolean).length ? { tokenHashes: sel.tokenHashes.filter(Boolean) } : {}),
    ...(sel.siteIds?.length ? { siteIds: sel.siteIds } : {}),
    tenantId: sel.tenantId ?? "",
    reason,
  };
  if (!secret || (!body.userIds.length && !body.signInIds.length && !body.tokenHashes?.length && !body.siteIds?.length && !body.tenantId)) return;
  const base = process.env.DATAPLANE_URL || "http://access-dataplane:3102";
  try {
    const res = await fetchWithTimeout(`${base}/tickets/revoke`, {
      timeoutMs: REVOKE_TIMEOUT_MS,
      method: "POST",
      headers: { "content-type": "application/json", "x-dataplane-secret": secret },
      body: JSON.stringify(body),
    });
    if (!res.ok) console.warn(`[tickets] revoke answered ${res.status}; the data plane's sign-in checks still apply`);
  } catch (e) {
    console.warn(`[tickets] revoke not delivered (${(e as Error).message}); the data plane's sign-in checks still apply`);
  }
}
