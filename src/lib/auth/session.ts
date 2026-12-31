import type { NextRequest } from "next/server";
import type { Prisma } from "@/generated/prisma/client";
import { reportCenterActivity } from "./center-activity";
import { reportLastProduct } from "@/lib/auth/captivo-id-client";
import { clientIp } from "@/lib/request-ip";
import { cookies, headers } from "next/headers";
import { db } from "@/lib/db";
import { generateToken, sha256 } from "./tokens";
import { cookieSecure } from "./cookies";
import { encrypt } from "@/lib/crypto";
import { cookieDomainMarker, cookieValues, sessionCookieScope, SESSION_COOKIE, type CookieScope } from "./session-cookie";
import { recordAdminAction } from "@/lib/audit/admin";
import { getSessionPolicy, sessionTtlMs, idleExpired, evictionIds } from "@/lib/policy/session-policy";
import { revokeTickets, type TicketRevokeReason } from "@/lib/gateway/ticket-revoke";
import { sessionLifetimeMs } from "./id-linked";
import { isSupportSession, supportOriginLive } from "@/lib/support/origin";

export { SESSION_COOKIE };

/** How a sign-in was made at an identity provider (Session.idp and friends). */
export interface IdpSignIn {
  idp: "captivo_id" | "oidc";
  issuer: string;
  sub?: string | null;
  sid?: string | null;
  /** The raw ID token; stored encrypted, sent back as id_token_hint at sign-out. */
  idToken?: string | null;
  /** A fresh sign-in asked for with prompt=login: the provider's auth_time (lib/auth/id-linked.ts). */
  reauthAt?: Date | null;
  /**
   * Captivo ID's session policy for this sign-in (lib/auth/oidc.ts
   * centerSessionLimit): the session ends no later than `expiresAt`, and
   * after `idleMinutes` without a request if that is stricter than the
   * workspace's idle timeout.
   */
  limit?: { expiresAt: Date; idleMinutes: number } | null;
  /**
   * Captivo ID's session ends with the browser ("Remember me" unticked; the
   * `captivo.browserSession` claim): so does this one's cookie.
   */
  browserOnly?: boolean;
}

/** The cookie scope of the current request's console host (lib/auth/session-cookie.ts). */
export async function requestCookieScope(): Promise<CookieScope> {
  const h = await headers();
  return sessionCookieScope(h.get("x-forwarded-host") ?? h.get("host"));
}

/**
 * The options a ca_session cookie is set with on this request's host.
 * `maxAge` null: a browser-session cookie, for a Captivo ID sign-in made
 * without "Remember me" (Session.browserOnly).
 */
export async function sessionCookieSetOptions(maxAge: number | null) {
  const scope = await requestCookieScope();
  return { httpOnly: true, secure: await cookieSecure(), sameSite: "lax" as const, path: "/", ...(maxAge === null ? {} : { maxAge }), domain: scope.domain };
}

// envTtlHours is the fallback session lifetime (hours) when no policy
// max-session-lifetime is set: the SESSION_TTL_HOURS env, else 12. The policy
// value (SessionPolicy.maxSessionHours, editable at /admin/policy) always wins.
function envTtlHours(): number {
  const h = Number(process.env.SESSION_TTL_HOURS ?? "12");
  return Number.isFinite(h) && h > 0 ? h : 12;
}

export async function createSession(
  userId: string,
  meta?: { userAgent?: string; ip?: string; amr?: string[]; idp?: IdpSignIn | null; emergency?: boolean },
): Promise<string> {
  const token = generateToken();
  const policy = await getSessionPolicy();
  // An emergency passkey's sign-in (Captivo ID bypassed) lives at most an hour.
  const ttl = sessionLifetimeMs(sessionTtlMs(policy.maxSessionHours, envTtlHours()), meta?.emergency === true);
  const expiresAt = sessionEnd(Date.now(), ttl, meta?.idp?.limit ?? null);

  // Concurrent-session cap: evict the user's oldest live sessions to make room.
  if (policy.maxConcurrentPerUser && policy.maxConcurrentPerUser > 0) {
    // App sign-ins are not counted: a phone is not a second browser, and
    // signing in to the console must not end the app's sign-in or vice versa.
    const active = await db.session.findMany({
      where: { userId, expiresAt: { gt: new Date() }, mobile: false },
      orderBy: { createdAt: "asc" },
      select: { id: true, tokenHash: true },
    });
    const evict = evictionIds(active, policy.maxConcurrentPerUser);
    if (evict.length) {
      await db.session.deleteMany({ where: { id: { in: evict } } });
      const hashes = active.filter((a) => evict.includes(a.id)).map((a) => a.tokenHash);
      await revokeTickets({ signInIds: evict, tokenHashes: hashes }, "session_ended");
    }
  }

  await db.session.create({
    data: {
      userId,
      tokenHash: sha256(token),
      expiresAt,
      userAgent: meta?.userAgent ?? null,
      ip: meta?.ip ?? null,
      // What the sign-in proved -- the policy that reads it is enforced BEFORE
      // this row exists, so the value here is a record, not a gate.
      amr: meta?.amr ?? [],
      // Where its cookie goes (lib/auth/session-cookie.ts): every caller sets
      // it on this request's scope right after.
      cookieDomain: cookieDomainMarker(await requestCookieScope()),
      emergency: meta?.emergency === true,
      ...(meta?.idp
        ? {
            idp: meta.idp.idp,
            idpIssuer: meta.idp.issuer,
            idpSub: meta.idp.sub ?? null,
            idpSid: meta.idp.sid ?? null,
            idpIdToken: meta.idp.idToken ? encrypt(meta.idp.idToken) : null,
            reauthAt: meta.idp.reauthAt ?? null,
            idleMinutes: meta.idp.limit?.idleMinutes ?? null,
            browserOnly: meta.idp.browserOnly === true,
          }
        : {}),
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

/**
 * When a sign-in made at `now` ends: the workspace's lifetime, or Captivo ID's
 * end for this sign-in when that comes first. Pure.
 */
export function sessionEnd(now: number, ttlMs: number, limit: { expiresAt: Date } | null): Date {
  const own = now + ttlMs;
  return new Date(limit && limit.expiresAt.getTime() < own ? limit.expiresAt.getTime() : own);
}

/** The idle timeout that applies: the stricter of the workspace's and the sign-in's own (Captivo ID's). Pure. */
export function effectiveIdleMinutes(workspace: number | null | undefined, signIn: number | null | undefined): number | null {
  const set = [workspace, signIn].filter((v): v is number => typeof v === "number" && v > 0);
  return set.length ? Math.min(...set) : null;
}

/**
 * The person behind a console sign-in, or null. `activity`: this request is
 * the person doing something (lib/auth/activity-request.ts, or an open remote
 * connection's minute check), which Captivo ID hears of for a Captivo ID
 * sign-in (lib/auth/center-activity.ts).
 */
export async function getSessionUser(token: string, opts: { activity?: boolean; supportOnly?: boolean } = {}) {
  if (!token) return null;
  const s = await db.session.findFirst({ where: { tokenHash: sha256(token) }, include: { user: true } });
  return s ? liveSessionUser(s, opts) : null;
}

/**
 * Whether the sign-in a database or Kubernetes ticket came from still holds,
 * the idle timeout included. The data plane asks when the ticket is used and
 * every minute of an open session, so, as with a remote desktop, an open
 * session keeps the sign-in from going idle. An agent's sign-in (lib/agent/session.ts)
 * is no console session: it holds until it expires.
 */
export async function ticketSignInHolds(sessionId: string): Promise<boolean> {
  const s = await db.session.findUnique({ where: { id: sessionId }, include: { user: true } });
  if (!s || s.expiresAt <= new Date()) return false;
  if (s.mobile) return s.user.status === "ACTIVE";
  return !!(await liveSessionUser(s, { activity: true }));
}

async function liveSessionUser(s: Prisma.SessionGetPayload<{ include: { user: true } }>, opts: { activity?: boolean; supportOnly?: boolean }) {
  if (s.expiresAt < new Date()) return null;
  // A support session lives only as long as the platform operator's own
  // console sign-in that opened it (lib/support/origin.ts): signing out there,
  // being disabled at Captivo ID (its back-channel logout ends that sign-in)
  // or that sign-in running out ends this one too, here and -- through the
  // data plane's minute check, which comes through this function -- in every
  // remote session it opened.
  if (opts.supportOnly && !isSupportSession(s)) return null;
  if (isSupportSession(s)) {
    if (!(await supportOriginLive(s.supportOriginId))) {
      await db.session.delete({ where: { id: s.id } }).catch(() => {});
      await revokeTickets({ signInIds: [s.id], tokenHashes: [s.tokenHash] }, "session_ended");
      await recordAdminAction({
        actor: { id: s.userId, email: s.user?.email ?? null },
        action: "platform.support.session_end",
        targetType: "tenant",
        summary: "[Captivo platform] Support session ended: the operator's own sign-in ended",
        metadata: { reason: "origin_ended" },
      });
      return null;
    }
  }
  // An app token is a bearer for /api/mobile only (lib/mobile/session.ts).
  if (s.mobile) return null;
  // A Captivo ID sign-in that does not name its Captivo ID session (made
  // before back-channel logout) cannot be ended one device at a time from
  // Captivo ID, so it is not a session; prisma/rls/legacy-sign-ins.sql
  // removes such rows at the 2.95.0 migration.
  if (s.idp === "captivo_id" && !s.idpSid) return null;
  if (s.user.status !== "ACTIVE") return null;
  // Idle timeout: lastSeenAt is the previous request's time, so this measures
  // true inactivity. Covers both console + vendor sessions (shared function).
  const policy = await getSessionPolicy();
  if (idleExpired(s.lastSeenAt, new Date(), effectiveIdleMinutes(policy.idleTimeoutMinutes, s.idleMinutes))) {
    await db.session.delete({ where: { id: s.id } }).catch(() => {});
    return null;
  }
  // sliding: update last-seen (extending expiry is optional — MVP only updates lastSeenAt)
  await db.session.update({ where: { id: s.id }, data: { lastSeenAt: new Date() } }).catch(() => {});
  if (opts.activity && !s.emergency && !isSupportSession(s)) reportCenterActivity(s);
  return s.user;
}

/** Ends a sign-in by its token (signing out), and the tickets issued from it
 *  (an SSH command, an .rdp file) with the sessions they started. */
export async function destroySession(token: string, reason: TicketRevokeReason = "signed_out"): Promise<void> {
  const rows = await db.session.findMany({ where: { tokenHash: sha256(token) }, select: { id: true } });
  await db.session.deleteMany({ where: { tokenHash: sha256(token) } });
  // Named by hash too, so the remote desktops opened in the browser with this
  // sign-in end now rather than at the data plane's next minute recheck. Only
  // when the row was this workspace's: a token from elsewhere names nothing.
  if (rows.length) await revokeTickets({ signInIds: rows.map((r) => r.id), tokenHashes: [sha256(token)] }, reason);
}
/** An admin ends someone's sign-in; its tickets and their sessions end too. */
/** False when there is no such sign-in in this workspace. */
export async function revokeSession(sessionId: string): Promise<boolean> {
  const row = await db.session.delete({ where: { id: sessionId }, select: { tokenHash: true } }).catch(() => null);
  if (!row) return false;
  await revokeTickets({ signInIds: [sessionId], tokenHashes: [row.tokenHash] }, "session_ended");
  return true;
}

// sessionCookieMaxAgeSeconds is the ca_session cookie's max-age, kept in lockstep
// with the session record's TTL: the policy max-session-lifetime governs, else
// the env fallback. Shared by every login path (passkey verify + OIDC) so the
// cookie never outlives the DB session (a policy of "1h" no longer left a 12h
// cookie behind).
export async function sessionCookieMaxAgeSeconds(emergency = false): Promise<number> {
  const policy = await getSessionPolicy();
  return sessionLifetimeMs(sessionTtlMs(policy.maxSessionHours, envTtlHours()), emergency) / 1000;
}

/** Create a DB-backed session for `userId` and set the `ca_session` cookie,
 *  identically to the passkey auth route. Used by non-passkey logins (OIDC). */
export async function startSession(userId: string, req: NextRequest, amr: string[] = [], idp: IdpSignIn | null = null): Promise<void> {
  // The cookie ends with the row: Captivo ID's end for this sign-in when it
  // comes before the workspace's lifetime.
  const own = await sessionCookieMaxAgeSeconds();
  const maxAge = idp?.limit ? Math.max(0, Math.min(own, Math.floor((idp.limit.expiresAt.getTime() - Date.now()) / 1000))) : own;
  const meta = {
    userAgent: req.headers.get("user-agent") ?? undefined,
    // The FIRST X-Forwarded-For hop is whatever the caller typed; clientIp
    // reads the one our own proxy wrote (see lib/request-ip.ts).
    ip: clientIp(req.headers),
    amr,
    idp,
  };
  const token = await createSession(userId, meta);
  (await cookies()).set(SESSION_COOKIE, token, await sessionCookieSetOptions(idp?.browserOnly ? null : maxAge));
}

/** Every ca_session value this request carries (lib/auth/session-cookie.ts cookieValues). */
export async function requestSessionTokens(): Promise<string[]> {
  return cookieValues((await headers()).get("cookie"), SESSION_COOKIE);
}

/**
 * The ca_session token of this request's sign-in, or null.
 *
 * Usually there is one value. While cookies move from the deployment's shared
 * domain to the workspace's own, a browser can send two, and the older one may
 * be another workspace's (invisible here under RLS) or a dead one; next's
 * cookies() keeps only the last of them. So with more than one, the live
 * console sign-in of THIS workspace is picked, preferring the one already on
 * this host's cookie domain.
 */
export async function currentSessionToken(): Promise<string | null> {
  const values = await requestSessionTokens();
  if (values.length <= 1) return values[0] ?? null;
  const rows = await db.session.findMany({
    where: { tokenHash: { in: values.map(sha256) }, mobile: false, expiresAt: { gt: new Date() } },
    select: { tokenHash: true, cookieDomain: true },
  });
  const marker = cookieDomainMarker(await requestCookieScope());
  const live = values.filter((v) => rows.some((r) => r.tokenHash === sha256(v)));
  const onScope = live.find((v) => rows.find((r) => r.tokenHash === sha256(v))?.cookieDomain === marker);
  return onScope ?? live[0] ?? null;
}

/** The current request's session id from the ca_session cookie, or null.
 *  Read-only — used by the admin sessions page to mark "this device" and to
 *  exclude the caller's own session from bulk-revoke. Does not touch auth state. */
export async function currentSessionId(): Promise<string | null> {
  const token = await currentSessionToken();
  if (!token) return null;
  const s = await db.session.findFirst({ where: { tokenHash: sha256(token) }, select: { id: true } });
  return s?.id ?? null;
}

/** What the console shows about this request's own sign-in, or null (none, or a support session). */
export interface CurrentSignIn {
  id: string;
  idp: string | null;
  emergency: boolean;
  reauthAt: Date | null;
  expiresAt: Date;
}

export async function currentSignIn(): Promise<CurrentSignIn | null> {
  const token = await currentSessionToken();
  if (!token) return null;
  return db.session.findFirst({
    where: { tokenHash: sha256(token), mobile: false },
    select: { id: true, idp: true, emergency: true, reauthAt: true, expiresAt: true },
  });
}
