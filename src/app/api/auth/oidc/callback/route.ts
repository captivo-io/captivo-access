import { NextRequest, NextResponse } from "next/server";
import { jwtVerify, createRemoteJWKSet, customFetch } from "jose";
import { tenantFetch } from "@/lib/net/guarded-fetch";
import { db } from "@/lib/db";
import { getOidcConfig, getOidcSecret } from "@/lib/auth/oidc-config";
import { discover, checkClaims, accessGrant, accessGrantFor, accessRoleForGrant, centerBrowserSession, centerSessionLimit, type IdClaims } from "@/lib/auth/oidc";
import { centerRoleOf, reconcileCenterRole } from "@/lib/auth/center-role";
import { readAmr, secondFactorGate } from "@/lib/auth/amr";
import { getSessionPolicy } from "@/lib/policy/session-policy";
import { captivoAccountUrl } from "@/lib/auth/captivo-id-client";
import { applyCenterTimeZone, grantTimeZone } from "@/lib/tenant/center-time-zone";
import { readOidcState, clearOidcState } from "@/lib/auth/oidc-state";
import { finishGuestSignIn } from "@/lib/live/guest-signin";
import { startSession, type IdpSignIn } from "@/lib/auth/session";
import { syncUserAtLogin } from "@/lib/directory/sync";
import { safeReturnTo } from "@/lib/auth/return-to";
import { managerBaseUrl } from "@/lib/url";
import { withTenantRoute } from "@/lib/tenant/request";
import { signWorkspaceClaim } from "@/lib/signup/workspace-claim";
import { PLATFORM_TENANT_ID } from "@/lib/tenant/constants";
import { tenantByOrg } from "@/lib/platform/sql";
import { consoleDomain } from "@/lib/tenant/console-domain";
import { currentTenantId } from "@/lib/tenant/context";
import { fetchWithTimeout } from "@/lib/net/fetch-timeout";
import { IDP_TIMEOUT_MS } from "@/lib/auth/oidc";
import { SLOW_SCOPE_BUDGET_MS } from "@/lib/tenant/scope";
import { assertWithinLimit, LimitError } from "@/lib/tenant/envelope";
import { revokeTickets } from "@/lib/gateway/ticket-revoke";
import { freshAuthTime } from "@/lib/auth/id-linked";
import { appRedirect, HANDOFF_COOKIE, HANDOFF_PATH } from "@/lib/mobile/handoff";
import { cookieSecure } from "@/lib/auth/cookies";

export const dynamic = "force-dynamic";

// Redirect back to /login with a generic, user-safe error code. The specific
// `reason` is logged server-side only (never shown to the user) so an opaque
// `error=sso` can be diagnosed from the manager logs. The base is the manager's
// public URL (managerBaseUrl), NOT req.nextUrl — behind the proxy the latter
// resolves to the container's own hostname and sends the browser somewhere it
// can't reach.
function fail(req: NextRequest, error: string, reason?: string) {
  console.error(`[oidc] login failed (${error})${reason ? `: ${reason}` : ""}`);
  return NextResponse.redirect(new URL(`/login?error=${error}`, managerBaseUrl(req)));
}

// A sign-in the Captivo Admin app started (api/mobile/auth/start) is waited on
// by the app in a system browser sheet. EVERY outcome must hand the phone back
// to the app: a refusal shown as a web page, or a forward to another host,
// leaves the sheet open on a console the app never connects to. The handoff
// cookie is cleared with it, so nothing carries the app's challenge elsewhere.
const APP_FINISH = `${HANDOFF_PATH}/finish`;

async function backToApp(error: string, reason?: string) {
  console.error(`[oidc] app sign-in refused (${error})${reason ? `: ${reason}` : ""}`);
  const res = NextResponse.redirect(appRedirect({ error }));
  res.cookies.set(HANDOFF_COOKIE, "", { path: HANDOFF_PATH, maxAge: 0, httpOnly: true, sameSite: "lax", secure: await cookieSecure() });
  return res;
}

async function handler(req: NextRequest) {
  const cfg = await getOidcConfig();
  const saved = await readOidcState();
  await clearOidcState(); // single-use, always cleared

  // A guest joining one live session: their own path, which never signs
  // anyone in to the console (lib/live/guest-signin.ts).
  if (saved?.guest) return finishGuestSignIn(req, { ...saved, guest: saved.guest });

  if (!cfg || !cfg.enabled) return fail(req, "sso", "sso_not_enabled");
  if (!saved) return fail(req, "sso", "no_saved_state (ca_oidc cookie missing/expired)");
  const forApp = saved.returnTo === APP_FINISH;
  const refuse = (error: string, reason?: string) => (forApp ? backToApp(error, reason) : fail(req, error, reason));

  const params = req.nextUrl.searchParams;
  const idpError = params.get("error");
  if (idpError) return refuse("sso", `idp_returned_error: ${idpError} ${params.get("error_description") ?? ""}`.trim());
  const code = params.get("code");
  const state = params.get("state");
  if (!code || !state || state !== saved.state) return refuse("sso", "missing_code_or_state_mismatch");

  let disc;
  try {
    disc = await discover(cfg.issuer, cfg.isPlatform === true);
  } catch (e) {
    return refuse("sso", `discover_failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  const secret = await getOidcSecret();
  if (!secret) return refuse("sso", "no_client_secret_saved");

  const redirectUri = `${managerBaseUrl(req)}/api/auth/oidc/callback`;
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: cfg.clientId,
    client_secret: secret,
    code_verifier: saved.codeVerifier,
  });
  let tokens: { id_token?: string; access_token?: string };
  try {
    // Bounded: the token endpoint is the customer's IdP. Without a ceiling a
    // sign-in can hang indefinitely on it.
    // A workspace's own IdP goes through the Cloud guard (lib/net/guarded-fetch):
    // its discovery document names these endpoints, so they are its choice too.
    const tokenInit = {
      timeoutMs: IDP_TIMEOUT_MS,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body,
    };
    const res = cfg.isPlatform ? await fetchWithTimeout(disc.token_endpoint, tokenInit) : await tenantFetch(disc.token_endpoint, tokenInit);
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return refuse("sso", `token_endpoint_${res.status}: ${detail.slice(0, 300)}`);
    }
    tokens = await res.json();
  } catch (e) {
    return refuse("sso", `token_request_threw: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!tokens.id_token) return refuse("sso", "no_id_token_in_response");

  // Verify the ID token: signature (JWKS) + iss + aud + exp/nbf via jose.
  let claims: IdClaims;
  try {
    const JWKS = cfg.isPlatform
      ? createRemoteJWKSet(new URL(disc.jwks_uri))
      : createRemoteJWKSet(new URL(disc.jwks_uri), {
          [customFetch]: (url: string, opts: { headers?: Headers }) => tenantFetch(url, { timeoutMs: IDP_TIMEOUT_MS, headers: Object.fromEntries(new Headers(opts?.headers).entries()) }),
        });
    const { payload } = await jwtVerify(tokens.id_token, JWKS, {
      // Verify against the issuer the IdP declares in discovery — that is what
      // it stamps into `iss` (Auth0 keeps a trailing slash the config strips).
      issuer: disc.issuer,
      audience: cfg.clientId,
      algorithms: ["RS256", "ES256", "PS256"],
    });
    claims = payload as IdClaims;
  } catch (e) {
    return refuse("sso", `id_token_verify_failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // What signing out needs later: the provider (Captivo ID or the workspace's
  // own), its sub/sid for a back-channel logout, and the ID token for
  // id_token_hint (stored encrypted, lib/auth/session.ts).
  const idp: IdpSignIn = {
    idp: cfg.isPlatform ? "captivo_id" : "oidc",
    issuer: disc.issuer,
    sub: typeof claims.sub === "string" ? claims.sub : null,
    sid: typeof claims.sid === "string" ? claims.sid : null,
    idToken: tokens.id_token,
    // A fresh sign-in the console asked for (reauth): the provider's auth_time,
    // when it is recent. Missing or stale, the sign-in still succeeds but does
    // not count as fresh (turning on an emergency passkey asks again).
    reauthAt: saved.reauth && cfg.isPlatform ? freshAuthTime((claims as { auth_time?: unknown }).auth_time, new Date()) : null,
    // Captivo ID's session policy, when the person's organisation applies it
    // to the products: this session ends with the Captivo ID session and
    // follows its idle timeout. Only from Captivo ID; a workspace's own
    // provider has no say over it.
    limit: cfg.isPlatform ? centerSessionLimit(claims) : null,
    // Captivo ID's session ends with the browser: so does this one's cookie.
    browserOnly: cfg.isPlatform && centerBrowserSession(claims),
  };

  // Remaining claim checks (azp/nonce/email_verified) + email extraction.
  const checked = checkClaims(claims, { issuer: disc.issuer, clientId: cfg.clientId, nonce: saved.nonce });
  // An address Captivo ID has not verified gets its own code: the person is
  // signed in there and only owes a click on the mailed link, which the login
  // page says. A tenant's own IdP keeps the generic refusal -- its remedy is
  // with their administrator, not in a Captivo account.
  if (!checked.ok && checked.reason === "email_verified" && cfg.isPlatform) {
    return refuse("email_unverified", `claim_check_failed: email_verified account=${captivoAccountUrl()}`);
  }
  if (!checked.ok) return refuse("sso", `claim_check_failed: ${checked.reason}`);
  const email = checked.email;

  // The workspace's second-factor requirement, decided BEFORE anything is
  // provisioned or consumed below: an invite must not be spent, nor a
  // workspace offered, on a sign-in that is about to be refused.
  const amr = readAmr(claims);
  const gate = secondFactorGate({
    required: (await getSessionPolicy()).requireSecondFactor,
    amr,
    steppedUp: saved.stepUp === true,
  });
  if (gate === "step_up") {
    console.info("[oidc] no second factor in amr; asking the provider to re-authenticate");
    const again = new URL("/api/auth/oidc/start", managerBaseUrl(req));
    again.searchParams.set("stepUp", "1");
    again.searchParams.set("returnTo", saved.returnTo);
    return NextResponse.redirect(again);
  }
  if (gate === "refuse") {
    // The login page turns this into "turn two-step on in your Captivo
    // account" when the provider is ours; the address is logged so an operator
    // reading the manager log sees the same hint.
    return refuse("mfa_required", `amr=${JSON.stringify(amr)}${cfg.isPlatform ? ` account=${captivoAccountUrl()}` : ""}`);
  }

  // The organisation this tenant belongs to, when the platform's own provider
  // signed the token on a tenant console. Null everywhere else: a tenant IdP's
  // token knows nothing about Captivo organisations, and the platform host is
  // nobody's workspace.
  const onTenantConsole = cfg.isPlatform && currentTenantId() !== PLATFORM_TENANT_ID;
  const tenantOrg = onTenantConsole
    ? (await db.tenant.findUnique({ where: { id: currentTenantId() }, select: { captivoOrgId: true } }))?.captivoOrgId ?? null
    : null;

  // The organisation's zone, owned by the centre (lib/tenant/center-time-zone.ts):
  // a token whose grant names this workspace's organisation carries it, which
  // heals a push this console missed. Never fatal to the sign-in.
  if (tenantOrg) {
    const zone = grantTimeZone(claims, tenantOrg);
    if (zone) await applyCenterTimeZone(zone).catch((e) => console.warn(`[oidc] could not apply the organisation time zone: ${e instanceof Error ? e.message : String(e)}`));
  }

  // Provisioning (spec §5): existing ACTIVE user, else redeem an invite, else reject.
  let user = await db.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } } });
  if (user) {
    // THE CENTRE'S WORD IS APPLIED AT EVERY SIGN-IN, not only the first
    // (lib/auth/center-role.ts). A user the centre manages whose grant for
    // this organisation is gone was removed there, so is refused and
    // disabled here; a role change there resets the console role.
    if (tenantOrg) {
      const grant = accessGrantFor(claims, tenantOrg);
      const verdict = reconcileCenterRole(user, grant ? grant.role : null);
      if (verdict.outcome === "revoked") {
        await db.user.update({ where: { id: user.id }, data: { status: "DISABLED" } });
        await revokeTickets({ userIds: [user.id] }, "user_disabled");
        console.info(`[oidc] no grant for the tenant's organisation; member removed at the centre: ${user.id}`);
        return refuse("center_revoked");
      }
      if (verdict.outcome === "update") {
        const { role, centerRole, status } = verdict;
        console.info(`[oidc] console role follows the centre: ${user.id} ${user.role} -> ${role} (${centerRole})`);
        user = await db.user.update({ where: { id: user.id }, data: { role, centerRole, status } });
      }
    }
    if (user.status !== "ACTIVE") return refuse("disabled");
    user = await rememberCaptivoSub(user, idp);
    const sync = await syncUserAtLogin({
      id: user.id,
      email: user.email,
      role: user.role,
      directoryManaged: user.directoryManaged,
    });
    if (sync.deprovisioned) return refuse("revoked");
    await startSession(user.id, req, amr, idp);
    return NextResponse.redirect(new URL(safeReturnTo(saved.returnTo), managerBaseUrl(req)));
  }

  const invite = await db.invite.findFirst({
    where: { email: { equals: email, mode: "insensitive" }, usedAt: null, expiresAt: { gt: new Date() } },
  });
  // Third branch: an identity Captivo ID says is entitled to Access but that
  // has no user and no invite anywhere yet -- the case the free tier creates.
  // `!invite` is part of the condition, not just the comment: a platform
  // operator who was invited to the console AND holds an ACCESS grant was
  // being redirected to workspace creation on every sign-in and could never
  // accept their invite. A live invite always wins.
  // Offered ONLY on the platform host: a grant says what the organisation
  // bought, not that this person belongs to the tenant whose console they
  // happen to be standing on.
  if (!invite && currentTenantId() === PLATFORM_TENANT_ID) {
    const grant = accessGrant(claims);
    if (grant) {
      // A workspace this organisation ALREADY has is not something to create
      // again. Without this, someone arriving at the platform host was shown
      // the address form, typed an address they had already chosen, and was
      // told at the submit that it was taken -- by themselves. The manager's
      // own hosts comment claimed this forwarding existed; it did not.
      // A closed workspace's address no longer resolves: the creation page
      // below says it was closed and until when support can restore it.
      const existing = await tenantByOrg(grant.org);
      const existingSlug = existing && !existing.deletedAt ? existing.slug : null;
      const domain = consoleDomain();
      if (existingSlug && domain) {
        // Not for the app: it asked THIS host (the platform console) for a
        // sign-in, and a different person's workspace is not that. Carrying
        // the handoff over would connect the app to an account it never
        // chose; the app says which account it needs instead.
        if (forApp) return backToApp("not_admin", "app sign-in on the platform host by a workspace member");
        return NextResponse.redirect(`https://${existingSlug}.${domain}`);
      }
      if (forApp) return backToApp("not_admin", "app sign-in on the platform host by an organisation with no workspace");
      const secret = process.env.CAPTIVO_ID_CLIENT_SECRET ?? "";
      const token = signWorkspaceClaim(
        { org: grant.org, orgName: grant.orgName, email, name: claims.name, ...(grantTimeZone(claims, grant.org) ? { timeZone: grantTimeZone(claims, grant.org)! } : {}) },
        secret,
      );
      const res = NextResponse.redirect(new URL("/workspace/new", managerBaseUrl(req)));
      // Path "/" and not "/workspace": RFC 6265 path-matching would send a
      // "/workspace" cookie to /workspace/new but NOT to /api/workspace/create,
      // so the page rendered and the submit behind it answered 401 forever.
      // The endpoint clears it at the same path -- a mismatched clear leaves
      // the cookie behind.
      res.cookies.set("captivo_workspace", token, {
        httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 15 * 60,
      });
      return res;
    }
  }

  // Fourth branch, on a TENANT console: no user and no invite, but the token
  // carries an ACCESS grant for this tenant's own organisation -- someone an
  // owner invited into the organisation at Captivo ID. They belong here by
  // the organisation's word, with the role the organisation gave them; a
  // console invite on top would be the same question asked twice. Only the
  // platform's own identity provider can say this: a tenant IdP's token knows
  // nothing about Captivo organisations and carries no such claim.
  if (!invite && onTenantConsole) {
    const grant = tenantOrg ? accessGrantFor(claims, tenantOrg) : null;
    if (grant) {
      // The plan's user cap. Invites check it when they are created; this
      // path creates a user with no invite, and on a workspace linked to an
      // organisation it is the ONLY way internal people arrive (the console
      // invites vendors only), so without this the cap held nobody back.
      try {
        await assertWithinLimit("maxUsers", await db.user.count());
      } catch (e) {
        if (e instanceof LimitError) return refuse("user_limit", `org member refused: ${e.key} ${e.max} reached on tenant ${currentTenantId()}`);
        throw e;
      }
      let joined;
      try {
        joined = await db.user.create({
          data: {
            email,
            name: claims.name || email.split("@")[0],
            role: accessRoleForGrant(grant.role),
            centerRole: centerRoleOf(grant.role),
            captivoSub: idp.idp === "captivo_id" ? idp.sub ?? null : null,
            status: "ACTIVE",
          },
        });
      } catch (e) {
        return refuse("sso", `org_member_create_failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      console.info(`[oidc] organisation member joined tenant ${currentTenantId()} as ${joined.role}`);
      const sync = await syncUserAtLogin({
        id: joined.id,
        email: joined.email,
        role: joined.role,
        directoryManaged: joined.directoryManaged,
      });
      if (sync.deprovisioned) return refuse("revoked");
      await startSession(joined.id, req, amr, idp);
      return NextResponse.redirect(new URL(safeReturnTo(saved.returnTo), managerBaseUrl(req)));
    }
  }

  if (!invite) {
    // The reason matters more here than anywhere else in this handler: the
    // three ways to reach this line look identical from the browser, and the
    // first live occurrence -- an entitled person whose token carried no
    // grants because the authorization request never asked for the captivo
    // scope -- took hours to tell apart from "genuinely not invited". No
    // email is logged: the tenant and the shape of the miss are enough.
    const onPlatform = currentTenantId() === PLATFORM_TENANT_ID;
    return fail(
      req,
      "no_account",
      onPlatform
        ? "no user, no invite, and no ACCESS grant in the token (is the captivo scope requested and released?)"
        : `no user and no invite on tenant ${currentTenantId()}`,
    );
  }

  // Atomically consume the invite; a race (or a passkey enrollment in flight)
  // that already used it makes updateMany match 0 rows → bail.
  const consumed = await db.invite.updateMany({ where: { id: invite.id, usedAt: null }, data: { usedAt: new Date() } });
  if (consumed.count === 0) return refuse("no_account", "invite_already_consumed");

  let created;
  try {
    created = await db.user.create({
      data: {
        email: invite.email,
        name: invite.name || claims.name || email.split("@")[0],
        role: invite.role,
        captivoSub: idp.idp === "captivo_id" ? idp.sub ?? null : null,
        status: "ACTIVE",
      },
    });
  } catch (e) {
    return refuse("sso", `user_create_failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  const sync = await syncUserAtLogin({
    id: created.id,
    email: created.email,
    role: created.role,
    directoryManaged: created.directoryManaged,
  });
  if (sync.deprovisioned) return refuse("revoked");
  await startSession(created.id, req, amr, idp);
  return NextResponse.redirect(new URL(safeReturnTo(saved.returnTo), managerBaseUrl(req)));
}

/**
 * A Captivo ID sign-in records the Captivo account it came with on the user
 * (User.captivoSub): from then on the user has a Captivo identity, and on a
 * workspace linked to an organisation signs in through Captivo ID rather than
 * with a local passkey (lib/auth/id-linked.ts). Only for Captivo ID: a
 * workspace's own provider says nothing about a Captivo account.
 */
async function rememberCaptivoSub<U extends { id: string; captivoSub: string | null }>(user: U, idp: IdpSignIn): Promise<U> {
  if (idp.idp !== "captivo_id" || !idp.sub || user.captivoSub === idp.sub) return user;
  await db.user.update({ where: { id: user.id }, data: { captivoSub: idp.sub } });
  return { ...user, captivoSub: idp.sub };
}

// Waits on the customer's identity provider for the token exchange, so the tenant
// scope (a transaction) needs a budget that outlasts it -- see SLOW_SCOPE_BUDGET_MS.
export const GET = withTenantRoute(handler, { budgetMs: SLOW_SCOPE_BUDGET_MS });
