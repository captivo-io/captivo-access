/**
 * Which OIDC provider this tenant signs in with.
 *
 * TWO DIFFERENT THINGS SHARE THIS SLOT:
 *
 *   - CAPTIVO ID, the platform's own provider: how one Captivo account
 *     reaches both products. Configured once in the environment rather than
 *     copied into every tenant's row (a secret duplicated per tenant is a
 *     secret rotated per tenant).
 *   - A tenant's OWN provider (their Okta, their Entra), the OidcConfig row.
 *
 * WHERE CAPTIVO ID IS CONFIGURED (Cloud), IT IS THE ONLY ONE (2.101.0). A
 * customer who wants their own provider connects it to their organisation in
 * Captivo ID (Enterprise sign-in), which then applies to every product with
 * the organisation's rules: second factor, session length, sign-out
 * everywhere, removal. A tenant row here used to bypass all of that; it is
 * no longer read, and the SSO page points to Captivo ID instead.
 *
 * A SELF-HOSTED CONSOLE never talks to Captivo ID (readPlatformOidc), so
 * there the tenant's own provider is the only single sign-on, as before.
 */

import { isSelfHosted } from "@/lib/deployment-mode";

export interface PlatformOidc {
  issuer: string;
  clientId: string;
  clientSecret: string;
}

export interface TenantOidc {
  enabled: boolean;
  issuer: string;
  clientId: string;
  hasSecret: boolean;
}

export type OidcSource =
  | { kind: "tenant" }
  | { kind: "platform"; config: PlatformOidc }
  | { kind: "none" };

/**
 * Read the platform provider from the environment.
 *
 * All three values or nothing: a half-configured provider produces a sign-in
 * button that fails at the token exchange, after the person has typed their
 * password.
 */
export function readPlatformOidc(env: Record<string, string | undefined>): PlatformOidc | null {
  // Never on a customer's own server. Captivo ID lives on the internet; a
  // self-hosted console that depended on it would be locked out whenever that
  // link was down, and permanently in an air-gapped network. Checked BEFORE the
  // variables, so setting them by accident -- by copying the hosted compose
  // file, say -- still changes nothing.
  if (isSelfHosted(env)) return null;

  const issuer = env.CAPTIVO_ID_ISSUER?.trim();
  const clientId = env.CAPTIVO_ID_CLIENT_ID?.trim();
  const clientSecret = env.CAPTIVO_ID_CLIENT_SECRET?.trim();
  if (!issuer || !clientId || !clientSecret) return null;
  return { issuer, clientId, clientSecret };
}

/**
 * Decide which provider applies.
 *
 * With Captivo ID configured it is always Captivo ID: a tenant row is ignored
 * (see above). Without it (self-hosted), the tenant's own provider when there
 * is one; a row that exists but is DISABLED means the tenant turned their own
 * federation off -- "no SSO", and the passkey path is what remains.
 */
export function pickOidcSource(tenant: TenantOidc | null, platform: PlatformOidc | null): OidcSource {
  if (platform) return { kind: "platform", config: platform };
  if (tenant) return tenant.enabled ? { kind: "tenant" } : { kind: "none" };
  return { kind: "none" };
}

/** Whether a workspace may sign in with a provider of its own: only where Captivo ID is not configured (self-hosted). */
export function ownProviderAllowed(env: Record<string, string | undefined>): boolean {
  return readPlatformOidc(env) === null;
}

/** Whether an issuer is Captivo ID's own (trailing slash and case ignored). */
export function isPlatformIssuer(issuer: string, platform: PlatformOidc | null): boolean {
  if (!platform) return false;
  const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();
  return norm(issuer) === norm(platform.issuer);
}

/*
 * A NOTE ON THE CALLBACK ORIGIN, so the idea is not tried again.
 *
 * The callback returns to the host the sign-in started on -- the tenant's own
 * console. Captivo ID therefore registers one exact redirect URI PER TENANT
 * console, and its list grows as tenants are created.
 *
 * Sending every tenant back to a single fixed console host was tried first, to
 * keep that list at one entry. It completes the OIDC handshake and then breaks
 * the thing that matters: this application resolves the tenant from the
 * REQUEST HOST and enforces isolation with row-level security keyed on it, so
 * the callback ran in the platform tenant's context and could not see the
 * person's own users -- and the session, had one been created, would have been
 * on the wrong host. A growing list of exact URIs is the smaller problem, and
 * it grows where new tenants are already provisioned with DNS and a
 * certificate.
 */
