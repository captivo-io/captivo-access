import type { NextRequest } from "next/server";
import { reportLastProduct } from "@/lib/auth/captivo-id-client";
import { clientIp } from "@/lib/request-ip";
import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { generateToken, sha256 } from "./tokens";
import { cookieSecure, cookieDomain } from "./cookies";
import { recordAdminAction } from "@/lib/audit/admin";
import { getSessionPolicy, sessionTtlMs, idleExpired, evictionIds } from "@/lib/policy/session-policy";
import { revokeTickets, type TicketRevokeReason } from "@/lib/gateway/ticket-revoke";

export const SESSION_COOKIE = "ca_session";

// envTtlHours is the fallback session lifetime (hours) when no policy
// max-session-lifetime is set: the SESSION_TTL_HOURS env, else 12. The policy
// value (SessionPolicy.maxSessionHours, editable at /admin/policy) always wins.
function envTtlHours(): number {
  const h = Number(process.env.SESSION_TTL_HOURS ?? "12");
  return Number.isFinite(h) && h > 0 ? h : 12;
}

export async function createSession(
  userId: string,
  meta?: { userAgent?: string; ip?: string; amr?: string[] },
): Promise<string> {
  const token = generateToken();
  const policy = await getSessionPolicy();
  const ttl = sessionTtlMs(policy.maxSessionHours, envTtlHours());

  // Concurrent-session cap: evict the user's oldest live sessions to make room.
  if (policy.maxConcurrentPerUser && policy.maxConcurrentPerUser > 0) {
    // App sign-ins are not counted: a phone is not a second browser, and
    // signing in to the console must not end the app's sign-in or vice versa.
    const active = await db.session.findMany({
      where: { userId, expiresAt: { gt: new Date() }, mobile: false },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    const evict = evictionIds(active, policy.maxConcurrentPerUser);
    if (evict.length) {
      await db.session.deleteMany({ where: { id: { in: evict } } });
      await revokeTickets({ signInIds: evict }, "session_ended");
    }
  }

  await db.session.create({
    data: {
      userId,
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + ttl),
      userAgent: meta?.userAgent ?? null,
      ip: meta?.ip ?? null,
      // What the sign-in proved -- the policy that reads it is enforced BEFORE
      // this row exists, so the value here is a record, not a gate.
      amr: meta?.amr ?? [],
    },
  });
  // Every sign-in path funnels through here -- passkey and the OIDC callback
  // both -- so this is the one place that knows someone actually landed in
  // Access. Support sessions write their row directly (lib/support/session.ts)
  // and deliberately do not come through here: a platform operator looking at
  // a customer's console is not that customer choosing a product.
  //
  // Awaited, not left dangling: an unawaited promise can be killed when the
  // response completes, and the preference would silently never be recorded.
  // reportLastProduct swallows its own failures, so this cannot break a login.
  try {
    const u = await db.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (u?.email) await reportLastProduct(u.email, "ACCESS");
  } catch {
    // A lookup failure is not a reason to refuse a session.
  }

  // The same funnel is the one place that knows every console sign-in, so it
  // is also where the audit trail gets its row. recordAdminAction never throws.
  const who = await db.user.findUnique({ where: { id: userId }, select: { email: true } }).catch(() => null);
  await recordAdminAction({
    actor: { id: userId, email: who?.email ?? null },
    action: "auth.sign_in",
    targetType: "user",
    targetId: userId,
    summary: `${who?.email ?? userId} signed in${meta?.amr?.length ? ` (${meta.amr.join(", ")})` : ""}`,
    metadata: { amr: meta?.amr ?? [] },
    clientIp: meta?.ip ?? null,
  });

  return token;
}

export async function getSessionUser(token: string) {
  if (!token) return null;
  const s = await db.session.findFirst({ where: { tokenHash: sha256(token) }, include: { user: true } });
  if (!s || s.expiresAt < new Date()) return null;
  // An app token is a bearer for /api/mobile only (lib/mobile/session.ts).
  if (s.mobile) return null;
  if (s.user.status !== "ACTIVE") return null;
  // Idle timeout: lastSeenAt is the previous request's time, so this measures
  // true inactivity. Covers both console + vendor sessions (shared function).
  const policy = await getSessionPolicy();
  if (idleExpired(s.lastSeenAt, new Date(), policy.idleTimeoutMinutes)) {
    await db.session.delete({ where: { id: s.id } }).catch(() => {});
    return null;
  }
  // sliding: update last-seen (extending expiry is optional — MVP only updates lastSeenAt)
  await db.session.update({ where: { id: s.id }, data: { lastSeenAt: new Date() } }).catch(() => {});
  return s.user;
}

/** Ends a sign-in by its token (signing out), and the tickets issued from it
 *  (an SSH command, an .rdp file) with the sessions they started. */
export async function destroySession(token: string, reason: TicketRevokeReason = "signed_out"): Promise<void> {
  const rows = await db.session.findMany({ where: { tokenHash: sha256(token) }, select: { id: true } });
  await db.session.deleteMany({ where: { tokenHash: sha256(token) } });
  await revokeTickets({ signInIds: rows.map((r) => r.id) }, reason);
}
/** An admin ends someone's sign-in; its tickets and their sessions end too. */
export async function revokeSession(sessionId: string): Promise<void> {
  await db.session.delete({ where: { id: sessionId } }).catch(() => {});
  await revokeTickets({ signInIds: [sessionId] }, "session_ended");
}

// sessionCookieMaxAgeSeconds is the ca_session cookie's max-age, kept in lockstep
// with the session record's TTL: the policy max-session-lifetime governs, else
// the env fallback. Shared by every login path (passkey verify + OIDC) so the
// cookie never outlives the DB session (a policy of "1h" no longer left a 12h
// cookie behind).
export async function sessionCookieMaxAgeSeconds(): Promise<number> {
  const policy = await getSessionPolicy();
  return sessionTtlMs(policy.maxSessionHours, envTtlHours()) / 1000;
}

/** Create a DB-backed session for `userId` and set the `ca_session` cookie,
 *  identically to the passkey auth route. Used by non-passkey logins (OIDC). */
export async function startSession(userId: string, req: NextRequest, amr: string[] = []): Promise<void> {
  const meta = {
    userAgent: req.headers.get("user-agent") ?? undefined,
    // The FIRST X-Forwarded-For hop is whatever the caller typed; clientIp
    // reads the one our own proxy wrote (see lib/request-ip.ts).
    ip: clientIp(req.headers),
    amr,
  };
  const token = await createSession(userId, meta);
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: await cookieSecure(),
    sameSite: "lax",
    path: "/",
    maxAge: await sessionCookieMaxAgeSeconds(),
    domain: cookieDomain(),
  });
}

/** The current request's session id from the ca_session cookie, or null.
 *  Read-only — used by the admin sessions page to mark "this device" and to
 *  exclude the caller's own session from bulk-revoke. Does not touch auth state. */
export async function currentSessionId(): Promise<string | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const s = await db.session.findFirst({ where: { tokenHash: sha256(token) }, select: { id: true } });
  return s?.id ?? null;
}
