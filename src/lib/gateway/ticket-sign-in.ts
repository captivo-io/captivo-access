import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { currentSessionToken } from "@/lib/auth/session";
import { sha256 } from "@/lib/auth/tokens";
import { SUPPORT_COOKIE } from "@/lib/support/session";

/**
 * The sign-in a ticket for a user's own app is issued from, sent to the data
 * plane with the ticket (dataplane/ticketauth.go). It checks the token the
 * same way it checks a browser remote desktop's (POST
 * /api/internal/session/resolve, or /api/internal/agent/resolve for an agent),
 * and a revocation names the id (lib/gateway/ticket-revoke.ts).
 */
export type TicketSignIn =
  | { sessionToken: string; sessionId: string }
  | { agentToken: string; agentTokenId: string };

/**
 * The console sign-in of this request for `userId`: the support session first,
 * then ca_session, as getCurrentUser reads them. Null when neither is a live
 * console session of that user.
 */
export async function consoleSignIn(userId: string): Promise<TicketSignIn | null> {
  const c = await cookies();
  for (const token of [c.get(SUPPORT_COOKIE)?.value, await currentSessionToken()]) {
    if (!token) continue;
    const s = await db.session.findFirst({
      where: { tokenHash: sha256(token), userId, mobile: false, expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    if (s) return { sessionToken: token, sessionId: s.id };
  }
  return null;
}
