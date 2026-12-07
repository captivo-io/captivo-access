// Moving ca_session from the deployment's shared COOKIE_DOMAIN to the
// workspace's own domain (lib/auth/session-cookie.ts) without signing anyone
// out and without leaving dead cookies behind.
//
// A browser signed in before the change holds its cookie on the legacy domain
// (`.cloud.captivo.io`), which every workspace and the platform console
// receive. On this workspace's console (the console calls this once per tab):
//   - a live sign-in of THIS workspace not yet on this host's domain is set
//     again on it, with the time it has left, and its row records that;
//   - the legacy-domain cookie is then deleted -- unless one of the values
//     the browser sent is ANOTHER workspace's sign-in: that cookie can only be
//     the legacy one (no other workspace sets this domain), and deleting it
//     from here would sign the person out there. It moves when they next
//     open that workspace;
//   - no live sign-in here: what is left of this host's own cookie is deleted.
// The Cookie header does not say which domain a value came from; the Session
// row's cookieDomain does (null: issued before the change, so legacy).

import { db } from "@/lib/db";
import { sha256 } from "./tokens";
import { anyOtherWorkspace } from "./sign-out";
import { cookieDomainMarker, cookieValues, serializeCookie, sessionCookieScope, SESSION_COOKIE } from "./session-cookie";

export async function syncSessionCookies(input: { cookieHeader: string | null; host: string | null; secure: boolean }): Promise<string[]> {
  const scope = sessionCookieScope(input.host);
  if (!scope.legacyDomains.length) return []; // self-hosted: nothing moved
  const values = cookieValues(input.cookieHeader, SESSION_COOKIE);
  if (!values.length) return [];

  const rows = await db.session.findMany({
    where: { tokenHash: { in: values.map(sha256) } },
    select: { id: true, tokenHash: true, expiresAt: true, cookieDomain: true, mobile: true, browserOnly: true },
  });
  const rowOf = (v: string) => rows.find((r) => r.tokenHash === sha256(v));
  const now = Date.now();
  const live = values.filter((v) => {
    const r = rowOf(v);
    return !!r && !r.mobile && r.expiresAt.getTime() > now;
  });
  const marker = cookieDomainMarker(scope);
  const out: string[] = [];

  if (live.length && !live.some((v) => rowOf(v)!.cookieDomain === marker)) {
    const v = live[0];
    const r = rowOf(v)!;
    out.push(serializeCookie(SESSION_COOKIE, v, { domain: scope.domain, maxAge: r.browserOnly ? null : (r.expiresAt.getTime() - now) / 1000, secure: input.secure }));
    await db.session.update({ where: { id: r.id }, data: { cookieDomain: marker } });
  }
  if (!live.length) {
    // Dead here: this host's own cookie goes (host-only and its domain).
    out.push(serializeCookie(SESSION_COOKIE, "", { maxAge: 0, secure: input.secure }));
    if (scope.domain) out.push(serializeCookie(SESSION_COOKIE, "", { domain: scope.domain, maxAge: 0, secure: input.secure }));
  }
  const others = values.filter((v) => !rowOf(v));
  if (!(await anyOtherWorkspace(others))) {
    for (const d of scope.legacyDomains) out.push(serializeCookie(SESSION_COOKIE, "", { domain: d, maxAge: 0, secure: input.secure }));
  }
  return out;
}
