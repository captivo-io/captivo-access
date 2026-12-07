// Where the console's sign-in cookies live, and the exact Set-Cookie headers
// that put them there and take them away. Pure: no database, no next/headers,
// so it is safe in tests and from any route.
//
// THE DOMAIN. Self-hosted keeps COOKIE_DOMAIN's meaning: the manager and every
// `<app>.access.<domain>` share one sign-in, so the cookie is set on that
// domain (or host-only when it is unset).
//
// On Cloud (MULTI_TENANT) every workspace console is `<slug>.<CONSOLE_DOMAIN>`
// and its apps are `<label>.<slug>.<CONSOLE_DOMAIN>` (lib/site/host-suffix.ts).
// A single COOKIE_DOMAIN (`.cloud.captivo.io`) sent one workspace's sign-in to
// every other workspace's hosts and to the platform console, and a sign-in to
// a second workspace overwrote the first's. So the cookie is scoped to the
// workspace's own domain, `.<slug>.<CONSOLE_DOMAIN>`, which still covers its
// app hosts (the data plane reads it there), and the platform console gets a
// host-only cookie of its own. COOKIE_DOMAIN stays configured on Cloud as the
// LEGACY domain: cookies issued before this change live there, and they are
// read, moved to the workspace's domain and deleted (lib/auth/cookie-sync.ts).
//
// A custom-domain app (Site.customDomain, a host the customer owns) was never
// under the cookie's domain and does not receive the cookie, before or after
// this change; an address under the workspace's own domain does.

import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { consoleDomain, slugFromHost } from "@/lib/tenant/console-domain";
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";

export const SESSION_COOKIE = "ca_session";
export const SUPPORT_COOKIE = "ca_support";
export const CHALLENGE_COOKIE = "ca_challenge";
export const RECOVER_COOKIE = "ca_recover";

export interface CookieScope {
  /** The Domain attribute for ca_session; undefined = host-only. */
  domain: string | undefined;
  /** Domains older cookies may still be on (Cloud: COOKIE_DOMAIN), never `domain` itself. */
  legacyDomains: string[];
}

function configuredDomain(): string | undefined {
  const d = process.env.COOKIE_DOMAIN?.trim();
  return d ? d : undefined;
}

/** Lower-cased host without port or trailing dot. */
export function bareHost(host: string | null | undefined): string {
  return (host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
}

/**
 * The cookie scope for a console request on `host`.
 *
 * Cloud: `.<slug>.<CONSOLE_DOMAIN>` on a workspace console, host-only on the
 * platform console (and on any host that is not a console, which only a
 * misrouted request reaches). Self-hosted: COOKIE_DOMAIN, unchanged.
 */
export function sessionCookieScope(host: string | null | undefined): CookieScope {
  const configured = configuredDomain();
  if (!multiTenantEnabled()) return { domain: configured, legacyDomains: [] };
  const cd = consoleDomain();
  const slug = slugFromHost(bareHost(host), cd);
  const domain = slug && cd && slug !== PLATFORM_TENANT_ID ? `.${slug}.${cd.toLowerCase()}` : undefined;
  const legacy = configured && configured.toLowerCase() !== domain ? [configured] : [];
  return { domain, legacyDomains: legacy };
}

/** What a Session row records about where its cookie went ("" = host-only). */
export function cookieDomainMarker(scope: CookieScope): string {
  return scope.domain ?? "";
}

/** Every value of cookie `name` in a Cookie request header, in order, without empties or repeats. */
export function cookieValues(header: string | null | undefined, name: string): string[] {
  if (!header) return [];
  const out: string[] = [];
  for (const part of header.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    let v = part.slice(i + 1).trim();
    try {
      v = decodeURIComponent(v);
    } catch {
      /* keep it raw */
    }
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

export interface CookieAttrs {
  domain?: string;
  path?: string;
  /** Seconds; null = a browser-session cookie (no Max-Age, gone when the browser closes). */
  maxAge: number | null;
  secure: boolean;
  httpOnly?: boolean;
}

/** One Set-Cookie header value. SameSite=Lax, HttpOnly unless told otherwise. */
export function serializeCookie(name: string, value: string, a: CookieAttrs): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${a.path ?? "/"}`];
  if (a.domain) parts.push(`Domain=${a.domain}`);
  if (a.maxAge !== null) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(a.maxAge))}`);
    if (a.maxAge <= 0) parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  }
  if (a.httpOnly !== false) parts.push("HttpOnly");
  if (a.secure) parts.push("Secure");
  parts.push("SameSite=Lax");
  return parts.join("; ");
}

/**
 * Set-Cookie headers that delete `name` on each of `domains` and host-only.
 * A cookie is only replaced by one with the same name, Domain and Path, so a
 * delete without the Domain it was set with leaves it in place -- which is how
 * the console's sign-out used to leave ca_session behind. Next's cookies()
 * keeps one header per name, so these are appended to the response raw.
 */
export function expireCookieHeaders(name: string, domains: (string | undefined)[], secure: boolean): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of [undefined, ...domains]) {
    const key = (d ?? "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(serializeCookie(name, "", { domain: d, maxAge: 0, secure }));
  }
  return out;
}

/**
 * Every Set-Cookie header a sign-out sends: ca_session and ca_support where
 * they were set and host-only, and the short-lived ceremony cookies
 * (ca_challenge, ca_recover), which are host-only. `keepLegacy` leaves the
 * legacy domain's ca_session alone when it holds ANOTHER workspace's sign-in
 * (lib/auth/cookie-sync.ts says when).
 */
export function signOutCookieHeaders(scope: CookieScope, secure: boolean, opts: { keepLegacy?: boolean } = {}): string[] {
  const sessionDomains = [scope.domain, ...(opts.keepLegacy ? [] : scope.legacyDomains)];
  return [
    ...expireCookieHeaders(SESSION_COOKIE, sessionDomains, secure),
    // ca_support is host-only by design (lib/support/session.ts); the scope's
    // domain is cleared too in case an older build ever widened it.
    ...expireCookieHeaders(SUPPORT_COOKIE, [scope.domain], secure),
    ...expireCookieHeaders(CHALLENGE_COOKIE, [], secure),
    ...expireCookieHeaders(RECOVER_COOKIE, [], secure),
  ];
}
