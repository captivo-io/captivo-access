import { fetchWithTimeout } from "@/lib/net/fetch-timeout";
import { tenantFetch } from "@/lib/net/guarded-fetch";

/**
 * Token exchange with the CUSTOMER's identity provider. A sign-in cannot wait
 * forever on it, and failing with a clear error beats a hung page.
 */
export const IDP_TIMEOUT_MS = 10_000;

import { createHash, randomBytes } from "node:crypto";

export function normalizeIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "");
}

export function randomUrlSafe(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function codeChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export type IdClaims = {
  iss?: string;
  /** The person at the provider; with `sid`, what a back-channel logout names. */
  sub?: string;
  /** The provider's session id (OIDC Front-/Back-Channel Logout), when it sends one. */
  sid?: string;
  aud?: string | string[];
  azp?: string;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  /**
   * How the person authenticated at the provider (RFC 8176). Captivo ID sends
   * `["pwd"]` or `["pwd","otp"]`; a tenant's own provider sends its own
   * vocabulary or nothing. Read through lib/auth/amr.ts, never directly.
   */
  amr?: unknown;
  /**
   * Grants issued by Captivo ID: which organisations this person may open,
   * for which product. Optional because a tenant may point its console at its
   * own identity provider, which knows nothing about Captivo products.
   */
  captivo?: {
    grants?: unknown;
    /** Captivo ID's session policy for product sessions; read through centerSessionLimit. */
    session?: unknown;
    /** Captivo ID 1.108: the sign-in was made without "Remember me"; read through centerBrowserSession. */
    browserSession?: unknown;
  };
};

/** The idle bounds accepted from the claim, in minutes: anything outside is not a policy Captivo ID sends. */
const CENTER_IDLE_MIN = 1;
const CENTER_IDLE_MAX = 30 * 24 * 60;

/**
 * Captivo ID's session policy for this sign-in, or null (the `captivo.session`
 * claim, Captivo ID 1.79): the organisation applies its session length to
 * the products. The console session ends at `expiresAt` at the latest (the
 * Captivo ID session's own end) and after `idleMinutes` without a request,
 * whichever of this and the workspace's own policy is stricter.
 *
 * PURE. Only for a token Captivo ID signed (the caller checks the provider);
 * a malformed value is ignored rather than guessed at, and the claim is absent
 * when no organisation of the person asked.
 */
export function centerSessionLimit(claims: IdClaims): { expiresAt: Date; idleMinutes: number } | null {
  const raw = claims?.captivo?.session;
  if (!raw || typeof raw !== "object") return null;
  const { expiresAt, idleSeconds } = raw as Record<string, unknown>;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
  if (typeof idleSeconds !== "number" || !Number.isFinite(idleSeconds)) return null;
  const idleMinutes = Math.floor(idleSeconds / 60);
  if (idleMinutes < CENTER_IDLE_MIN || idleMinutes > CENTER_IDLE_MAX) return null;
  return { expiresAt: new Date(expiresAt * 1000), idleMinutes };
}

/**
 * Whether Captivo ID's session for this sign-in ends with the browser
 * ("Remember me" unticked; the `captivo.browserSession` claim, Captivo ID
 * 1.108). The console's cookie then ends with the browser too: otherwise
 * Access stays signed in after a restart while Captivo ID says the person
 * is signed out. Exactly `true` only; anything else keeps the cookie as before.
 */
export function centerBrowserSession(claims: IdClaims): boolean {
  return claims?.captivo?.browserSession === true;
}

// Claim checks that do NOT need network I/O. Signature + exp/nbf are verified by
// jose.jwtVerify in the callback BEFORE this runs; this enforces the rest.
export function checkClaims(
  claims: IdClaims,
  expect: { issuer: string; clientId: string; nonce: string },
): { ok: true; email: string } | { ok: false; reason: string } {
  if (claims.iss !== expect.issuer) return { ok: false, reason: "iss" };
  const aud = claims.aud;
  const audOk = Array.isArray(aud) ? aud.includes(expect.clientId) : aud === expect.clientId;
  if (!audOk) return { ok: false, reason: "aud" };
  // When multiple audiences are present, azp (authorized party) must be our client.
  if (Array.isArray(aud) && aud.length > 1 && claims.azp !== expect.clientId) return { ok: false, reason: "azp" };
  if (!claims.nonce || claims.nonce !== expect.nonce) return { ok: false, reason: "nonce" };
  if (claims.email_verified !== true) return { ok: false, reason: "email_verified" };
  const email = claims.email?.trim().toLowerCase();
  if (!email) return { ok: false, reason: "email" };
  return { ok: true, email };
}

/**
 * The ACCESS grant in a Captivo ID token, or null.
 *
 * Fails closed on anything unexpected. The claim arrives from a verified
 * token, so this is not a trust boundary in itself -- but a misconfigured or
 * upgraded issuer sending a different shape must produce "no grant" rather
 * than a crashed callback, because the callback is the only way in.
 *
 * An organisation id and a usable name are both required: the name becomes the
 * workspace's name and seeds its slug. Grants missing either are skipped;
 * a person with access to multiple organisations should still get the first
 * usable one even if one grant is malformed.
 */
export function accessGrant(claims: IdClaims): { org: string; orgName: string; role: string } | null {
  if (!claims || typeof claims !== "object") return null;
  const grants = claims.captivo?.grants;
  if (!Array.isArray(grants)) return null;
  for (const g of grants) {
    if (!g || typeof g !== "object") continue;
    const rec = g as Record<string, unknown>;
    if (rec.product !== "ACCESS") continue;
    const org = typeof rec.org === "string" ? rec.org.trim() : "";
    const orgName = typeof rec.orgName === "string" ? rec.orgName.trim() : "";
    const role = typeof rec.role === "string" ? rec.role : "";
    if (!org || !orgName) continue;
    return { org, orgName, role };
  }
  return null;
}

/**
 * The ACCESS grant for ONE organisation, or null.
 *
 * A person can belong to several organisations and carry a grant for each;
 * on a tenant's console only the grant naming THAT tenant's organisation
 * says anything about whether they belong here. `accessGrant` above picks
 * the first usable one, which is right for "do they hold Access at all"
 * (the platform host) and wrong for "may they enter this workspace".
 */
export function accessGrantFor(claims: IdClaims, org: string): { org: string; orgName: string; role: string } | null {
  if (!org) return null;
  const grants = claims?.captivo?.grants;
  if (!Array.isArray(grants)) return null;
  for (const g of grants) {
    if (!g || typeof g !== "object") continue;
    const rec = g as Record<string, unknown>;
    if (rec.product !== "ACCESS") continue;
    if (typeof rec.org !== "string" || rec.org.trim() !== org) continue;
    const orgName = typeof rec.orgName === "string" ? rec.orgName.trim() : "";
    if (!orgName) continue;
    return { org, orgName, role: typeof rec.role === "string" ? rec.role : "" };
  }
  return null;
}

/**
 * The console role an organisation member arrives with.
 *
 * The centre's roles are about the organisation; the console's are about the
 * console. An owner or admin of the organisation runs its workspace; a member
 * is STAFF -- a person who uses access through it, not one who configures it.
 * Anything unknown reads as STAFF, never as ADMIN.
 */
export function accessRoleForGrant(role: unknown): "ADMIN" | "STAFF" {
  return role === "OWNER" || role === "ADMIN" ? "ADMIN" : "STAFF";
}

/**
 * The scope Captivo ID exposes its grant claim under.
 *
 * WITHOUT IT THE TOKEN CARRIES NO GRANTS. An OpenID provider releases a claim
 * only when the scope that maps to it was requested, so a login that asks for
 * `openid email profile` receives a perfectly valid token with no `captivo`
 * claim in it -- and every downstream check that reads grants then answers
 * "none". That is not a hypothetical: the free-tier sign-up path here reads
 * the ACCESS grant to decide whether to offer workspace creation, and without
 * this scope it fell through to `no_account` for people who were entitled.
 */
export const CAPTIVO_SCOPE = "captivo";

/** Requested on every login, whoever the identity provider is. */
const BASE_SCOPES = ["openid", "email", "profile"];

/**
 * The scope string for an authorization request, given what the IdP advertises.
 *
 * ASKED FOR ONLY WHEN THE IdP ADVERTISES IT. `captivo` is not a standard
 * scope, and a tenant pointing its console at Keycloak, Entra or Auth0 has an
 * issuer that has never heard of it -- several answer an unknown scope with
 * `invalid_scope` and refuse the whole request, which would turn a working
 * self-hosted login into a dead one. Discovery already states the answer in
 * `scopes_supported`, so the request adapts to the issuer instead of the
 * deployment having to be configured to match it.
 *
 * A missing or malformed `scopes_supported` yields the base scopes: the field
 * is only RECOMMENDED by the discovery spec, and "the IdP did not say" must
 * mean "do not ask for the non-standard thing".
 */
export function authorizationScope(scopesSupported: unknown): string {
  const supported = Array.isArray(scopesSupported) ? scopesSupported : [];
  const scopes = supported.includes(CAPTIVO_SCOPE) ? [...BASE_SCOPES, CAPTIVO_SCOPE] : BASE_SCOPES;
  return scopes.join(" ");
}

type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; userinfo_endpoint?: string; scopes_supported?: unknown; end_session_endpoint?: string };
const discoveryCache = new Map<string, { at: number; doc: Discovery }>();
const DISCOVERY_TTL_MS = 5 * 60 * 1000;

/** `trusted`: Captivo ID, the platform's own provider; a workspace's IdP is fetched through the Cloud guard. */
export async function discover(issuer: string, trusted = false): Promise<Discovery> {
  const norm = normalizeIssuer(issuer);
  const cached = discoveryCache.get(norm);
  if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.doc;
  const url = `${norm}/.well-known/openid-configuration`;
  const init = { timeoutMs: IDP_TIMEOUT_MS, headers: { accept: "application/json" } };
  const res = trusted ? await fetchWithTimeout(url, init) : await tenantFetch(url, init);
  if (!res.ok) throw new Error(`discovery_failed_${res.status}`);
  const doc = (await res.json()) as Discovery;
  // `issuer` is the authoritative value the IdP stamps into every token's `iss`
  // (it may differ from the configured issuer by a trailing slash — e.g. Auth0).
  // The ID-token `iss` is verified against THIS, not the slash-stripped config.
  if (!doc.issuer || !doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) throw new Error("discovery_incomplete");
  discoveryCache.set(norm, { at: Date.now(), doc });
  return doc;
}
