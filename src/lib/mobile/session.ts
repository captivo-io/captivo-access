import { db } from "@/lib/db";
import { reportCenterActivity } from "@/lib/auth/center-activity";
import { generateToken, sha256 } from "@/lib/auth/tokens";
import { isSupportSession } from "@/lib/support/origin";
import { pkceMatches } from "./handoff";

/**
 * App sign-ins are Session rows with `mobile` set, so everything that ends a
 * person's sessions -- Captivo ID single sign-out, removal, a role change, an
 * admin revoking it on the sessions page, a disabled account -- ends the
 * phone's too, with no second list to keep in step.
 *
 * They are NOT held to the console's idle timeout or lifetime policy: those
 * are written for browsers on shared machines, and a phone that is signed out
 * every twelve hours cannot be woken by a push to approve anything. Thirty
 * days from sign-in, then the app signs in again (usually one tap, the centre
 * still knows the person).
 */
export const MOBILE_SESSION_DAYS = 30;
const CODE_TTL_MS = 2 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The identity provider side of the console sign-in an app sign-in is handed over from. */
export interface HandedFrom {
  idp: string | null;
  idpIssuer: string | null;
  idpSub: string | null;
  idpSid: string | null;
}

/**
 * A provider sign-in the app may be handed: a Captivo ID one must name its
 * Captivo ID session (`sid`), or closing that device at Captivo ID could not
 * reach the app. Pure.
 */
export function reachableFrom(from: HandedFrom): boolean {
  return from.idp !== "captivo_id" || !!from.idpSid;
}

/**
 * A one-time code for the app, bound to its PKCE challenge. The app's sign-in
 * keeps the provider sign-in it came from (Session.mobileVia): the
 * back-channel logout that names that provider session ends the app's too.
 */
export async function issueMobileCode(
  userId: string,
  challenge: string,
  meta: { amr: string[]; userAgent?: string | null; ip?: string | null; from: HandedFrom },
): Promise<string> {
  const code = generateToken();
  await db.session.create({
    data: {
      userId,
      tokenHash: sha256(code),
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
      mobile: true,
      mobileChallenge: challenge,
      mobileVia: meta.from.idp ?? "local",
      idp: meta.from.idp,
      idpIssuer: meta.from.idpIssuer,
      idpSub: meta.from.idpSub,
      idpSid: meta.from.idpSid,
      amr: meta.amr,
      userAgent: meta.userAgent ?? null,
      ip: meta.ip ?? null,
    },
  });
  return code;
}

/**
 * Trades a code + verifier for the app's bearer token. Single use: the row's
 * hash is swapped conditionally, so a second redemption of the same code (or
 * two racing) finds nothing. A wrong verifier burns the code.
 */
export async function redeemMobileCode(
  code: unknown,
  verifier: unknown,
  device?: string | null,
): Promise<{ token: string; userId: string } | null> {
  if (typeof code !== "string" || !code) return null;
  const row = await db.session.findFirst({
    where: { tokenHash: sha256(code), mobile: true, mobileChallenge: { not: null } },
    select: { id: true, userId: true, mobileChallenge: true, expiresAt: true },
  });
  if (!row || !row.mobileChallenge) return null;
  if (row.expiresAt < new Date() || !pkceMatches(verifier, row.mobileChallenge)) {
    await db.session.deleteMany({ where: { id: row.id } });
    return null;
  }
  const token = generateToken();
  const res = await db.session.updateMany({
    where: { id: row.id, tokenHash: sha256(code) },
    data: {
      tokenHash: sha256(token),
      mobileChallenge: null,
      expiresAt: new Date(Date.now() + MOBILE_SESSION_DAYS * DAY_MS),
      lastSeenAt: new Date(),
      ...(device ? { userAgent: device.slice(0, 200) } : {}),
    },
  });
  return res.count === 1 ? { token, userId: row.userId } : null;
}

export function bearerToken(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(h.trim());
  return m ? m[1] : null;
}

/** The person behind an app bearer token, with the sign-in's own id. */
export async function mobileSessionFromRequest(req: Request) {
  const token = bearerToken(req);
  if (!token) return null;
  const s = await db.session.findFirst({
    where: { tokenHash: sha256(token), mobile: true, mobileChallenge: null },
    include: { user: true },
  });
  if (!s || s.expiresAt < new Date() || s.user.status !== "ACTIVE") return null;
  // Support opens a workspace for an hour, in the browser; never the app.
  if (isSupportSession(s)) return null;
  // From before 2.95.0 (no record of the sign-in it came from), or a Captivo
  // ID one that does not name its session: closing its device at Captivo ID
  // could not reach it, so it opens nothing and the app signs in again.
  if (!s.mobileVia || !reachableFrom(s)) return null;
  await db.session.update({ where: { id: s.id }, data: { lastSeenAt: new Date() } }).catch(() => {});
  // Someone is using the app: Captivo ID hears of it, at most every five
  // minutes (lib/auth/center-activity.ts). The app asks while it is open.
  reportCenterActivity(s);
  return { sessionId: s.id, user: s.user };
}

export async function endMobileSession(sessionId: string): Promise<void> {
  await db.session.deleteMany({ where: { id: sessionId, mobile: true } });
}
