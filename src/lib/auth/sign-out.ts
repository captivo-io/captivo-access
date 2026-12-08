// The console's sign-out: ends this browser's sign-ins here, says which
// cookies to delete, and where the browser goes next.
//
// Ending the Access session alone was not a sign-out. Someone who came in
// through Captivo ID still had a session there, so "Sign in with Captivo",
// the product switcher or ID's launcher signed them straight back in without
// a password, and Portal and other workspaces stayed signed in. So a sign-in
// that came through Captivo ID is sent on to ID's end_session endpoint, which
// ends the ID session and signs the person out of the other products, and
// comes back to this console's /login. A sign-in through the workspace's own
// provider goes to that provider's end_session_endpoint when its discovery
// names one and the workspace has not turned it off. Everything else (a
// passkey, a self-hosted install without Captivo ID) stays local.
//
// Captivo ID accepts `<console origin>/login` as post_logout_redirect_uri for
// exactly the consoles it accepts a sign-in from (captivo-id src/clients.ts:
// redirect and post-logout URIs are built from the same origin list), so every
// console that signed someone in through it can be returned to.

import { db } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { sha256 } from "./tokens";
import { destroySession } from "./session";
import { discover } from "./oidc";
import { ownProviderAllowed, readPlatformOidc } from "./oidc-source";
import { endSupportSessionByToken } from "@/lib/support/session";
import { resolveTenantBySessionToken } from "@/lib/tenant/internal";
import { currentTenantId } from "@/lib/tenant/context";
import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { cookieValues, sessionCookieScope, signOutCookieHeaders, SESSION_COOKIE, SUPPORT_COOKIE } from "./session-cookie";

export interface SignOutInput {
  /** The request's Cookie header. */
  cookieHeader: string | null;
  /** The console host the request came to (x-forwarded-host / host). */
  host: string | null;
  /** This console's public origin (managerBaseUrl), no trailing slash. */
  base: string;
  secure: boolean;
}

export interface SignOutResult {
  /** Where the browser goes: the provider's sign-out, or this console's /login. */
  redirect: string;
  /** The Set-Cookie headers, appended to the response as they are. */
  setCookies: string[];
}

type SignedInRow = { idp: string | null; idpIssuer: string | null; idpIdToken: string | null };

function hint(row: SignedInRow): string | null {
  if (!row.idpIdToken) return null;
  try {
    return decrypt(row.idpIdToken);
  } catch {
    return null; // a rotated key: sign out without the hint
  }
}

const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();

/** Captivo ID's end-session address for this console, or null where there is no Captivo ID (self-hosted). */
export function captivoIdSignOutUrl(base: string, idToken: string | null): string | null {
  const cfg = readPlatformOidc(process.env);
  if (!cfg) return null;
  const u = new URL(`${cfg.issuer.replace(/\/+$/, "")}/session/end`);
  u.searchParams.set("client_id", cfg.clientId);
  u.searchParams.set("post_logout_redirect_uri", `${base}/login`);
  if (idToken) u.searchParams.set("id_token_hint", idToken);
  u.searchParams.set("ui_locales", "en");
  return u.toString();
}

/**
 * The workspace's own provider's sign-out, or null: the workspace turned it
 * off, the provider changed since this sign-in, or discovery names no
 * end_session_endpoint (or could not be read, which must not block a sign-out).
 */
export async function ownProviderSignOutUrl(row: SignedInRow, base: string): Promise<string | null> {
  // A workspace's own provider exists only where Captivo ID does not (oidc-source.ts).
  if (!ownProviderAllowed(process.env)) return null;
  const cfg = await db.oidcConfig.findUnique({
    where: { tenantId: currentTenantId() },
    select: { enabled: true, issuer: true, clientId: true, signOutAtProvider: true },
  }).catch(() => null);
  if (!cfg || !cfg.signOutAtProvider || !row.idpIssuer) return null;
  let endpoint: string | undefined;
  try {
    const disc = await discover(cfg.issuer, false);
    // The provider this sign-in came from, not one configured since.
    if (norm(disc.issuer) !== norm(row.idpIssuer)) return null;
    endpoint = disc.end_session_endpoint;
  } catch (e) {
    console.warn(`[logout] provider discovery failed; signed out here only: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  if (!endpoint) return null;
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  u.searchParams.set("client_id", cfg.clientId);
  u.searchParams.set("post_logout_redirect_uri", `${base}/login`);
  const idToken = hint(row);
  if (idToken) u.searchParams.set("id_token_hint", idToken);
  return u.toString();
}

/**
 * Whether one of these ca_session values is a sign-in of ANOTHER workspace.
 * Before per-workspace cookie domains every workspace shared one cookie on
 * COOKIE_DOMAIN; that cookie, when it is someone else's, must not be deleted
 * from here (it would sign the person out of that workspace).
 */
export async function anyOtherWorkspace(values: string[]): Promise<boolean> {
  if (!multiTenantEnabled()) return false;
  for (const v of values) {
    const tid = await resolveTenantBySessionToken(sha256(v)).catch(() => null);
    if (tid && tid !== currentTenantId()) return true;
  }
  return false;
}

export async function signOut(input: SignOutInput): Promise<SignOutResult> {
  const scope = sessionCookieScope(input.host);
  const values = cookieValues(input.cookieHeader, SESSION_COOKIE);
  const supports = cookieValues(input.cookieHeader, SUPPORT_COOKIE);

  // This workspace's rows for them (RLS), read before they are deleted: they
  // say which provider the sign-in came through.
  const rows = values.length
    ? await db.session.findMany({
        where: { tokenHash: { in: values.map(sha256) } },
        select: { tokenHash: true, idp: true, idpIssuer: true, idpIdToken: true, mobile: true },
      })
    : [];
  const here = values.filter((v) => rows.some((r) => r.tokenHash === sha256(v)));
  // Ends the row, the tickets issued from it, and the remote desktops and
  // isolated browsers opened with it (lib/gateway/ticket-revoke.ts).
  for (const v of here) await destroySession(v, "signed_out");
  // A platform support session on this host ends with the same button.
  for (const v of supports) await endSupportSessionByToken(v);

  const others = values.filter((v) => !here.includes(v));
  const keepLegacy = scope.legacyDomains.length > 0 && (await anyOtherWorkspace(others));
  const setCookies = signOutCookieHeaders(scope, input.secure, { keepLegacy });

  const row = rows.find((r) => !r.mobile && r.idp);
  let redirect: string | null = null;
  if (row?.idp === "captivo_id") redirect = captivoIdSignOutUrl(input.base, hint(row));
  else if (row?.idp === "oidc") redirect = await ownProviderSignOutUrl(row, input.base);
  return { redirect: redirect ?? `${input.base}/login`, setCookies };
}
