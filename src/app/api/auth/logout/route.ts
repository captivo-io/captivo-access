import { NextResponse, type NextRequest } from "next/server";
import { signOut } from "@/lib/auth/sign-out";
import { cookieSecure } from "@/lib/auth/cookies";
import { managerBaseUrl } from "@/lib/url";
import { bareHost } from "@/lib/auth/session-cookie";
import { withTenantRoute } from "@/lib/tenant/request";
import { SLOW_SCOPE_BUDGET_MS } from "@/lib/tenant/scope";
import { STATIC_PAGE_CSP } from "@/lib/security/csp";

export const dynamic = "force-dynamic";

// Sign-out. A top-level form POST (works without JavaScript) answers 303 to
// where the browser goes next: Captivo ID's or the workspace provider's
// sign-out when the sign-in came through one, else this console's /login
// (lib/auth/sign-out.ts). The sign-out button also calls it with
// `Accept: application/json` and gets that address back, so it can say so when
// the sign-out failed instead of pretending it worked.
//
// Clear-Site-Data: "cache" only. The pages of the console are not stored for
// later, but a cached one must not be shown after sign-out. "cookies" is NOT
// sent: it clears every cookie of the registrable domain (captivo.io), which
// would also sign the person out of Portal, Captivo ID and other workspaces in
// ways nobody asked for; the cookies this console owns are deleted one by one
// with the Domain and Path they were set with instead. "storage" would wipe the
// console's own per-browser preferences for no gain.

function sameSite(req: NextRequest): boolean {
  // A cross-site page must not be able to sign someone out (or clear their
  // cookies) with a hidden form. Browsers send Sec-Fetch-Site; Origin is the
  // fallback for those that do not.
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return bareHost(new URL(origin).host) === bareHost(req.headers.get("x-forwarded-host") ?? req.headers.get("host"));
  } catch {
    return false;
  }
}

async function handler(req: NextRequest): Promise<Response> {
  const wantsJson = (req.headers.get("accept") ?? "").includes("application/json");
  const base = managerBaseUrl(req);
  if (!sameSite(req)) {
    return wantsJson ? NextResponse.json({ error: "cross_site" }, { status: 403 }) : new NextResponse("Forbidden", { status: 403 });
  }
  let result;
  try {
    result = await signOut({
      cookieHeader: req.headers.get("cookie"),
      host: req.headers.get("x-forwarded-host") ?? req.headers.get("host"),
      base,
      secure: await cookieSecure(),
    });
  } catch (e) {
    // Nothing is cleared: the sign-in may still be live on the server, and a
    // browser that forgot its cookie could not try again.
    console.error(`[logout] sign-out failed: ${e instanceof Error ? e.message : String(e)}`);
    if (wantsJson) return NextResponse.json({ error: "signout_failed" }, { status: 500, headers: { "cache-control": "no-store" } });
    return new NextResponse(failurePage(), { status: 500, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": STATIC_PAGE_CSP } });
  }
  const res = wantsJson
    ? NextResponse.json({ ok: true, redirect: result.redirect })
    : new NextResponse(null, { status: 303, headers: { location: result.redirect } });
  for (const c of result.setCookies) res.headers.append("set-cookie", c);
  res.headers.set("cache-control", "no-store");
  return res;
}

function failurePage(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign-out failed · Captivo Access</title></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5">
<h1 style="font-size:1.25rem">You are not signed out yet</h1>
<p>Captivo Access could not end your sign-in. Your session is still active. Try again; if it keeps failing, close the browser and contact your administrator.</p>
<form method="post" action="/api/auth/logout"><button type="submit">Try again</button></form>
<p><a href="/">Back to the console</a></p>
</body></html>`;
}

// Tenant-scoped: the workspace's rows, its own provider settings and the
// cookie domain all come from the console host. Budgeted for the provider's
// discovery document and the data plane's revocation call.
export const POST = withTenantRoute(handler, { budgetMs: SLOW_SCOPE_BUDGET_MS });
