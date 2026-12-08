// OIDC Back-Channel Logout 1.0, the receiving side: the identity provider
// POSTs a signed logout token when a person's session there ends, and the
// console ends the sign-ins that came from that session.
//
// Two providers may send one:
// - Captivo ID (Cloud). Its token names the ID session by `sid` (the ID token
//   of the sign-in carried the same `sid`, stored on Session.idpSid), so
//   closing one device in Captivo ID ends only that device's sign-in here.
// - The workspace's own OIDC provider, when it supports back-channel logout and
//   the administrator registered this console's address with it. Same rules,
//   checked against that provider's issuer, keys and the workspace's client id.
//
// A self-hosted console without its own provider has nobody to listen to: the
// route answers 404.
//
// The checks are the specification's (section 2.6), plus a replay cache:
// signature against the provider's JWKS, `iss` exact, `aud` this client,
// `iat` recent, `exp` (when present) not passed, the back-channel `events`
// member, no `nonce`, a `jti` not seen before, and a `sid` or a `sub`.

import { createHash } from "node:crypto";
import { createRemoteJWKSet, customFetch, decodeJwt, decodeProtectedHeader, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { db } from "@/lib/db";
import { currentTenantId } from "@/lib/tenant/context";
import { tenantFetch } from "@/lib/net/guarded-fetch";
import { discover, IDP_TIMEOUT_MS } from "./oidc";
import { readPlatformOidc } from "./oidc-source";

export const BACKCHANNEL_EVENT = "http://schemas.openid.net/event/backchannel-logout";
/** How old a logout token may be (its `iat`), and how far ahead of our clock. */
export const MAX_AGE_S = 300;
export const FUTURE_SKEW_S = 60;
/** How long a used `jti` is remembered: the token's own life (ID: 120 s) is well inside it. */
export const REPLAY_TTL_MS = 10 * 60_000;
const ALGORITHMS = ["ES256", "RS256", "PS256", "ES384", "RS384", "PS384", "ES512", "RS512", "PS512", "EdDSA"];
const MAX_TOKEN_LENGTH = 16_384;

export class LogoutTokenError extends Error {}

export interface LogoutClaims {
  iss: string;
  jti: string;
  sub: string | null;
  sid: string | null;
  /** Seconds since the epoch, for the replay record's life. */
  exp: number | null;
}

/**
 * Verifies a logout token. Throws LogoutTokenError with the reason (logged,
 * never shown). `keys` is the provider's JWKS; `now` is for tests.
 */
export async function verifyLogoutToken(
  token: string,
  opts: { issuer: string; audience: string; keys: JWTVerifyGetKey; now?: number },
): Promise<LogoutClaims> {
  if (!token || token.length > MAX_TOKEN_LENGTH) throw new LogoutTokenError("missing_or_oversized");
  let typ: string | undefined;
  try {
    typ = decodeProtectedHeader(token).typ;
  } catch {
    throw new LogoutTokenError("malformed");
  }
  // RFC 8417 / Back-Channel Logout: "logout+jwt" is recommended; a provider
  // that predates it sends "JWT" or nothing.
  if (typ !== undefined && !["logout+jwt", "application/logout+jwt", "jwt"].includes(typ.toLowerCase())) {
    throw new LogoutTokenError(`typ_${typ}`);
  }
  const nowS = Math.floor((opts.now ?? Date.now()) / 1000);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, opts.keys, {
      issuer: opts.issuer,
      audience: opts.audience,
      algorithms: ALGORITHMS,
      currentDate: new Date(nowS * 1000),
      clockTolerance: FUTURE_SKEW_S,
    }));
  } catch (e) {
    throw new LogoutTokenError(`verify_${e instanceof Error ? (e as { code?: string }).code ?? e.message : "failed"}`);
  }
  if (typeof payload.iat !== "number") throw new LogoutTokenError("no_iat");
  if (payload.iat < nowS - MAX_AGE_S) throw new LogoutTokenError("stale_iat");
  if (payload.iat > nowS + FUTURE_SKEW_S) throw new LogoutTokenError("future_iat");
  const events = payload.events as Record<string, unknown> | undefined;
  const event = events && typeof events === "object" ? events[BACKCHANNEL_EVENT] : undefined;
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new LogoutTokenError("no_event");
  if ("nonce" in payload) throw new LogoutTokenError("nonce_present");
  if (typeof payload.jti !== "string" || !payload.jti) throw new LogoutTokenError("no_jti");
  const sub = typeof payload.sub === "string" && payload.sub ? payload.sub : null;
  const sid = typeof (payload as { sid?: unknown }).sid === "string" && (payload as { sid: string }).sid ? (payload as { sid: string }).sid : null;
  if (!sub && !sid) throw new LogoutTokenError("no_sid_or_sub");
  return { iss: payload.iss as string, jti: payload.jti, sub, sid, exp: typeof payload.exp === "number" ? payload.exp : null };
}

/** Which provider a token claims to come from, before it is verified. */
export function unverifiedIssuer(token: string): string | null {
  try {
    const iss = decodeJwt(token).iss;
    return typeof iss === "string" ? iss : null;
  } catch {
    return null;
  }
}

export interface LogoutProvider {
  idp: "captivo_id" | "oidc";
  /** The issuer as the provider's discovery states it (what Session.idpIssuer holds). */
  issuer: string;
  /** This console's client id there: the token's audience. */
  clientId: string;
  keys: JWTVerifyGetKey;
  /** For the audit summary. */
  label: string;
}

const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();
const jwksCache = new Map<string, JWTVerifyGetKey>();

function jwks(uri: string, trusted: boolean): JWTVerifyGetKey {
  const key = `${trusted ? "t" : "g"}|${uri}`;
  let k = jwksCache.get(key);
  if (!k) {
    k = trusted
      ? createRemoteJWKSet(new URL(uri))
      : createRemoteJWKSet(new URL(uri), {
          [customFetch]: (url: string, o: { headers?: Headers }) => tenantFetch(url, { timeoutMs: IDP_TIMEOUT_MS, headers: Object.fromEntries(new Headers(o?.headers).entries()) }),
        });
    jwksCache.set(key, k);
  }
  return k;
}

/**
 * The provider a token from `iss` may come from, for this workspace: Captivo
 * ID, or the workspace's own enabled provider. "none" when the console has no
 * provider at all (self-hosted without one), "unknown" for any other issuer.
 */
export async function providerFor(iss: string | null): Promise<LogoutProvider | "none" | "unknown"> {
  const platform = readPlatformOidc(process.env);
  // A workspace's own provider exists only where Captivo ID does not (oidc-source.ts).
  const own = platform ? null : await db.oidcConfig.findUnique({
    where: { tenantId: currentTenantId() },
    select: { enabled: true, issuer: true, clientId: true },
  }).catch(() => null);
  const ownOn = own && own.enabled && own.issuer ? own : null;
  if (!platform && !ownOn) return "none";
  if (!iss) return "unknown";
  if (platform && norm(iss) === norm(platform.issuer)) {
    const disc = await discover(platform.issuer, true);
    if (disc.issuer !== iss) return "unknown";
    return { idp: "captivo_id", issuer: disc.issuer, clientId: platform.clientId, keys: jwks(disc.jwks_uri, true), label: "Captivo ID" };
  }
  if (ownOn && norm(iss) === norm(ownOn.issuer)) {
    const disc = await discover(ownOn.issuer, false);
    if (disc.issuer !== iss) return "unknown";
    let label = "the identity provider";
    try { label = new URL(disc.issuer).host; } catch { /* keep */ }
    return { idp: "oidc", issuer: disc.issuer, clientId: ownOn.clientId, keys: jwks(disc.jwks_uri, false), label };
  }
  return "unknown";
}

/**
 * Records the token as used. False when it was used before (a replay). Uses
 * ON CONFLICT DO NOTHING: the route runs inside the tenant's transaction,
 * where a unique-violation error would abort everything after it.
 */
export async function claimJti(claims: LogoutClaims, now = Date.now()): Promise<boolean> {
  const key = createHash("sha256").update(`${claims.iss}\n${claims.jti}`).digest("hex");
  await db.logoutTokenUse.deleteMany({ where: { expiresAt: { lt: new Date(now) } } }).catch(() => undefined);
  const until = Math.max(now + REPLAY_TTL_MS, (claims.exp ?? 0) * 1000 + 60_000);
  const r = await db.logoutTokenUse.createMany({
    data: [{ tenantId: currentTenantId(), key, expiresAt: new Date(until) }],
    skipDuplicates: true,
  });
  return r.count === 1;
}

/**
 * The sign-ins a verified token names in this workspace: by `sid` when it has
 * one (and `sub` too when it has both), else every sign-in of that `sub`.
 * Always of the same provider and issuer.
 */
export function sessionsWhere(p: Pick<LogoutProvider, "idp" | "issuer">, c: Pick<LogoutClaims, "sid" | "sub">) {
  return {
    idp: p.idp,
    idpIssuer: p.issuer,
    ...(c.sid ? { idpSid: c.sid } : {}),
    ...(c.sub ? { idpSub: c.sub } : {}),
  };
}
