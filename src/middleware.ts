import { NextResponse, type NextRequest } from "next/server";
import { ACTIVITY_HEADER, isActivityRequest } from "@/lib/auth/activity-request";
import { needsSameOrigin } from "@/lib/http/machine-paths";
import { isSameOriginRequest } from "@/lib/http/same-origin";
import { viewerOrigin } from "@/lib/http/viewer-host";
import { buildCsp, framedBySelf, isPagePath, newNonce } from "@/lib/security/csp";

// NOTE: SESSION_COOKIE is NOT imported here from @/lib/auth/session — that
// module drags in the db.ts (Prisma) and tokens.ts (@node-rs/argon2 native
// binding) chain; since middleware runs on the Edge runtime, that breaks the
// build (node:url / argon2 wasm export errors). We keep the constant as a
// literal here; it must stay in sync with the value in session.ts ("ca_session").
const SESSION_COOKIE = "ca_session";
const SUPPORT_COOKIE = "ca_support"; // platform support session on a tenant host (see lib/support/session.ts)

const PROTECTED = ["/settings", "/admin"]; // under (app)
const PUBLIC = ["/login", "/recover", "/setup", "/invite", "/reset", "/not-me", "/api/auth", "/api/health"];

/**
 * The request as the server sees it: with ACTIVITY_HEADER set here only,
 * never taken from the browser (lib/auth/activity-request.ts).
 *
 * Every page (anything outside /api) also gets its Content-Security-Policy
 * here, with a fresh nonce: on the request, so Next.js puts the nonce on its
 * own scripts and the root layout on the theme script, and on the response,
 * so the browser enforces it (lib/security/csp.ts). Public pages such as
 * /login take the same path. (Before 2.106 only /live had a policy, a lone
 * frame-ancestors from next.config.ts; /login and the rest had none.)
 */
function forward(req: NextRequest): NextResponse {
  const headers = new Headers(req.headers);
  headers.delete(ACTIVITY_HEADER);
  if (isActivityRequest(req)) headers.set(ACTIVITY_HEADER, "1");
  const { pathname } = req.nextUrl;
  if (!isPagePath(pathname)) return NextResponse.next({ request: { headers } });
  const csp = buildCsp(newNonce(), { framedBySelf: framedBySelf(pathname), viewer: viewerOrigin(req.headers), dev: process.env.NODE_ENV === "development" });
  headers.set("Content-Security-Policy", csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("Content-Security-Policy", csp);
  return res;
}

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  // Anything that can act with a console cookie must come from the console itself.
  if (needsSameOrigin(pathname) && !isSameOriginRequest(req)) {
    return NextResponse.json({ error: "cross_site" }, { status: 403 });
  }
  if (PUBLIC.some((p) => pathname === p || pathname.startsWith(p + "/")) || pathname.startsWith("/_next")) {
    return forward(req);
  }
  const hasSession = !!req.cookies.get(SESSION_COOKIE)?.value || !!req.cookies.get(SUPPORT_COOKIE)?.value;
  if (PROTECTED.some((p) => pathname === p || pathname.startsWith(p + "/")) && !hasSession) {
    return NextResponse.redirect(new URL("/login", req.nextUrl));
  }
  return forward(req);
}
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
