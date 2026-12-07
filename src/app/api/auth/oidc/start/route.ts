import { NextRequest, NextResponse } from "next/server";
import { getOidcConfig } from "@/lib/auth/oidc-config";
import { discover, randomUrlSafe, codeChallengeS256, authorizationScope } from "@/lib/auth/oidc";
import { setOidcState } from "@/lib/auth/oidc-state";
import { safeReturnTo } from "@/lib/auth/return-to";
import { managerBaseUrl } from "@/lib/url";
import { withTenantRoute } from "@/lib/tenant/request";
import { currentSessionToken, getSessionUser } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

async function handler(req: NextRequest) {
  const cfg = await getOidcConfig();
  // Browser redirects use managerBaseUrl (the public URL), NOT req.nextUrl —
  // behind the proxy the latter resolves to the container's own hostname.
  const base = managerBaseUrl(req);
  if (!cfg || !cfg.enabled) return NextResponse.redirect(new URL("/login", base));

  const returnTo = safeReturnTo(req.nextUrl.searchParams.get("returnTo"));
  // Set by the callback when a sign-in came back without the second factor the
  // workspace requires. The provider is asked to authenticate afresh rather
  // than reuse its session -- see secondFactorGate in lib/auth/amr.ts.
  const stepUp = req.nextUrl.searchParams.get("stepUp") === "1";
  // A fresh Captivo ID sign-in asked for by the console itself, to turn on an
  // emergency passkey (lib/auth/id-linked.ts): prompt=login and max_age=0, so
  // the provider authenticates again and states auth_time in the ID token.
  // Only towards Captivo ID; a workspace's own provider has no use for it.
  const reauth = req.nextUrl.searchParams.get("reauth") === "1" && cfg.isPlatform;
  // Already signed in to this console: go straight in. This is the door
  // Captivo ID's account page and the other products' switchers link to, and
  // sending a signed-in person on to Captivo ID anyway asked them to sign in
  // there whenever Captivo ID's own session had ended first -- while typing
  // the console's address opened it at once. A step-up or a re-authentication
  // is a request to sign in again, and always goes on.
  if (!stepUp && !reauth) {
    const token = await currentSessionToken();
    if (token && (await getSessionUser(token))) return NextResponse.redirect(new URL(returnTo, base));
  }

  const state = randomUrlSafe();
  const nonce = randomUrlSafe();
  const codeVerifier = randomUrlSafe(64);

  // The whole discovery document, not just the endpoint: `scopes_supported`
  // decides whether this issuer is asked for the captivo scope (see
  // authorizationScope).
  let disc: Awaited<ReturnType<typeof discover>>;
  try {
    disc = await discover(cfg.issuer, cfg.isPlatform === true);
  } catch (e) {
    console.error(`[oidc] start failed (sso): discover_failed: ${e instanceof Error ? e.message : String(e)}`);
    return NextResponse.redirect(new URL("/login?error=sso", base));
  }

  await setOidcState({ state, nonce, codeVerifier, returnTo, stepUp, reauth });

  const redirectUri = `${managerBaseUrl(req)}/api/auth/oidc/callback`;
  const url = new URL(disc.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", authorizationScope(disc.scopes_supported));
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", codeChallengeS256(codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  // This product has one language, so say so. Without ui_locales the identity centre
  // fell back to its own default (Turkish) and rendered a Turkish sign-in form to
  // someone who had just been reading an English console.
  url.searchParams.set("ui_locales", "en");
  if (stepUp || reauth) url.searchParams.set("prompt", "login");
  if (reauth) url.searchParams.set("max_age", "0");
  return NextResponse.redirect(url);
}

export const GET = withTenantRoute(handler);
