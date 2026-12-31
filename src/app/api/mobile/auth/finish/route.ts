import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { cookieSecure } from "@/lib/auth/cookies";
import { currentSessionToken, destroySession, getSessionUser, sessionCookieSetOptions, SESSION_COOKIE } from "@/lib/auth/session";
import { sha256 } from "@/lib/auth/tokens";
import { appRedirect, HANDOFF_COOKIE, HANDOFF_PATH, readHandoff } from "@/lib/mobile/handoff";
import { consoleOrigin } from "@/lib/http/console-origin";
import { CONFIRM_PAGE_CSP, confirmPage } from "@/lib/mobile/confirm-page";
import { workspaceView } from "@/lib/mobile/views";
import { mobileCan } from "@/lib/mobile/route";
import { issueMobileCode, reachableFrom } from "@/lib/mobile/session";
import { isSupportSession } from "@/lib/support/origin";
import { clientIp } from "@/lib/request-ip";
import { withTenantRoute } from "@/lib/tenant/request";

export const dynamic = "force-dynamic";

/** Every refusal is still a redirect to the app -- an error page in a sheet the
 * app is waiting on would leave the person nowhere to go. */
const toApp = (params: Record<string, string>) => new NextResponse(null, { status: 303, headers: { location: appRedirect(params), "cache-control": "no-store" } });

/** The sign-in this browser brings: its hand-off, its session and who it is, or why it goes no further. */
async function arrival() {
  const jar = await cookies();
  const challenge = readHandoff(jar.get(HANDOFF_COOKIE)?.value);
  if (!challenge) return { error: "expired" } as const;
  const token = (await currentSessionToken()) ?? "";
  const user = token ? await getSessionUser(token) : null;
  if (!user) return { error: "signin" } as const;
  // Vendors use their own portal in the browser; the app is for the people who
  // run the workspace, and on the platform host for the platform's operators.
  const admin = mobileCan(user.role, "read_console") || mobileCan(user.role, "manage_tenants");
  // The app's sign-in belongs to the provider session this browser signed in
  // with: closing that device at Captivo ID (back-channel logout) ends it.
  const web = await db.session.findFirst({ where: { tokenHash: sha256(token) }, select: { amr: true, emergency: true, supportOriginId: true, idp: true, idpIssuer: true, idpSub: true, idpSid: true } });
  // A support session and an emergency passkey's sign-in last an hour and end
  // with what they came from; the app's would last thirty days with no tie to it.
  if (!web || web.emergency || isSupportSession({ supportOriginId: web.supportOriginId, user })) return { error: "signin" } as const;
  return { challenge, token, user, admin, web } as const;
}

async function forgetHandoff() {
  (await cookies()).set(HANDOFF_COOKIE, "", { path: HANDOFF_PATH, maxAge: 0, httpOnly: true, sameSite: "lax", secure: await cookieSecure() });
}

/** The browser session only carried this sign-in to here; it is not left behind in the phone's browser. */
async function dropBrowserSession(token: string) {
  await destroySession(token, "session_ended");
  // Deleted on the Domain it was set with (this host's scope, lib/auth/session-cookie.ts).
  (await cookies()).set(SESSION_COOKIE, "", await sessionCookieSetOptions(0));
}

/**
 * Where the console's Captivo ID sign-in lands for the app. It asks before
 * anything is handed over (lib/mobile/confirm-page.ts) and changes nothing.
 */
export const GET = withTenantRoute(async () => {
  const at = await arrival();
  if ("error" in at) {
    await forgetHandoff();
    return toApp({ error: at.error! });
  }
  if (!at.admin) {
    await forgetHandoff();
    await dropBrowserSession(at.token);
    return toApp({ error: "not_admin" });
  }
  const ws = await workspaceView();
  return new NextResponse(confirmPage({ email: at.user.email, workspace: ws.name }), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": CONFIRM_PAGE_CSP, "referrer-policy": "same-origin" },
  });
});

/** The person's answer on that page. Taken only from this very host: a resource's own page is the same site, not the same origin. */
export const POST = withTenantRoute(async (req: NextRequest) => {
  const origin = req.headers.get("origin");
  if (!origin || origin !== consoleOrigin(req.headers)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const at = await arrival();
  await forgetHandoff();
  if ("error" in at) return toApp({ error: at.error! });
  const answer = (await req.formData().catch(() => null))?.get("answer");
  await dropBrowserSession(at.token);
  if (answer !== "yes") return toApp({ error: "cancelled" });
  if (!at.admin) return toApp({ error: "not_admin" });

  const from = { idp: at.web.idp ?? null, idpIssuer: at.web.idpIssuer ?? null, idpSub: at.web.idpSub ?? null, idpSid: at.web.idpSid ?? null };
  if (!reachableFrom(from)) return toApp({ error: "signin" });
  const code = await issueMobileCode(at.user.id, at.challenge, {
    amr: at.web.amr,
    userAgent: "Captivo Admin app",
    ip: clientIp(req.headers) ?? null,
    from,
  });
  return toApp({ code });
});
