import { describe, it, expect } from "vitest";
import { readPlatformOidc, pickOidcSource, isPlatformIssuer } from "./oidc-source";

const PLATFORM = { issuer: "https://id.captivo.io", clientId: "captivo-access", clientSecret: "s3cret" };
// Captivo ID is a hosted-service feature, so every case below that expects it
// to be read must say it is running the hosted service.
const SAAS = { CAPTIVO_DEPLOYMENT: "saas" };
const TENANT = { enabled: true, issuer: "https://acme.okta.com", clientId: "abc", hasSecret: true };

describe("platform provider from the environment", () => {
  it("reads it when all three values are present", () => {
    expect(readPlatformOidc({
      ...SAAS,
      CAPTIVO_ID_ISSUER: PLATFORM.issuer,
      CAPTIVO_ID_CLIENT_ID: PLATFORM.clientId,
      CAPTIVO_ID_CLIENT_SECRET: PLATFORM.clientSecret,
    })).toEqual(PLATFORM);
  });

  it("treats a HALF configuration as none", () => {
    // A half-configured provider produces a sign-in button that fails at the
    // token exchange -- after the person has typed their password.
    expect(readPlatformOidc({ ...SAAS, CAPTIVO_ID_ISSUER: PLATFORM.issuer })).toBeNull();
    expect(readPlatformOidc({ ...SAAS, CAPTIVO_ID_ISSUER: PLATFORM.issuer, CAPTIVO_ID_CLIENT_ID: "x" })).toBeNull();
    expect(readPlatformOidc({ ...SAAS })).toBeNull();
  });

  it("ignores whitespace-only values", () => {
    expect(readPlatformOidc({
      ...SAAS, CAPTIVO_ID_ISSUER: "  ", CAPTIVO_ID_CLIENT_ID: "x", CAPTIVO_ID_CLIENT_SECRET: "y",
    })).toBeNull();
  });

  it("is NEVER read on a customer's own server", () => {
    // Captivo ID lives on the internet. A self-hosted console that depended on
    // it would be locked out whenever that link was down, and permanently in an
    // air-gapped network. Setting the variables must not be enough.
    const configured = {
      CAPTIVO_ID_ISSUER: PLATFORM.issuer,
      CAPTIVO_ID_CLIENT_ID: PLATFORM.clientId,
      CAPTIVO_ID_CLIENT_SECRET: PLATFORM.clientSecret,
    };
    expect(readPlatformOidc({ ...configured, CAPTIVO_DEPLOYMENT: "self-hosted" })).toBeNull();
    // Unset means self-hosted: an installation that does not declare itself is
    // treated as someone else's server, so the failure is a missing button
    // rather than a dependency nobody asked for.
    expect(readPlatformOidc(configured)).toBeNull();
    // A typo is not "saas" either.
    expect(readPlatformOidc({ ...configured, CAPTIVO_DEPLOYMENT: "SaaS" })).toBeNull();
  });
});

describe("which provider applies", () => {
  it("with Captivo ID configured it is always Captivo ID: a tenant row is ignored (2.101.0)", () => {
    // A customer's own provider is connected to their organisation in Captivo
    // ID, where the organisation's rules apply to every product.
    expect(pickOidcSource(TENANT, PLATFORM)).toEqual({ kind: "platform", config: PLATFORM });
    expect(pickOidcSource({ ...TENANT, enabled: false }, PLATFORM)).toEqual({ kind: "platform", config: PLATFORM });
  });

  it("self-hosted (no Captivo ID): the tenant's own provider applies", () => {
    expect(pickOidcSource(TENANT, null)).toEqual({ kind: "tenant" });
  });

  it("falls back to the platform provider when the tenant has none", () => {
    expect(pickOidcSource(null, PLATFORM)).toEqual({ kind: "platform", config: PLATFORM });
  });

  it("self-hosted: a tenant who DISABLED their SSO has none", () => {
    // Disabling is a deliberate act meaning "no SSO"; the passkey path remains.
    expect(pickOidcSource({ ...TENANT, enabled: false }, null)).toEqual({ kind: "none" });
  });

  it("no tenant and no platform means no SSO -- passkey and password remain", () => {
    expect(pickOidcSource(null, null)).toEqual({ kind: "none" });
  });

  it("no tenant and a half-configured platform means no SSO", () => {
    expect(pickOidcSource(null, readPlatformOidc({ CAPTIVO_ID_ISSUER: "x" }))).toEqual({ kind: "none" });
  });
});


describe("a tenant row that names Captivo ID itself", () => {
  // The SSO page used to open prefilled with Captivo ID's issuer and client ID;
  // pressing Save stored them as the tenant's "own" provider with no secret.
  // On two Cloud tenants that replaced the working Captivo ID button with one
  // that failed at the token exchange.
  const COPY = { enabled: true, issuer: "https://id.captivo.io", clientId: "captivo-access", hasSecret: false };

  it("is ignored: sign-in stays on Captivo ID, enabled or not", () => {
    expect(pickOidcSource(COPY, PLATFORM)).toEqual({ kind: "platform", config: PLATFORM });
    expect(pickOidcSource({ ...COPY, enabled: false }, PLATFORM)).toEqual({ kind: "platform", config: PLATFORM });
    expect(pickOidcSource({ ...COPY, issuer: "https://ID.captivo.io/" }, PLATFORM)).toEqual({ kind: "platform", config: PLATFORM });
  });

  it("a real provider of the tenant's still wins, and without a platform nothing is ignored", () => {
    expect(isPlatformIssuer("https://acme.okta.com", PLATFORM)).toBe(false);
    expect(isPlatformIssuer("https://id.captivo.io/", PLATFORM)).toBe(true);
    expect(isPlatformIssuer("https://id.captivo.io", null)).toBe(false);
    expect(pickOidcSource(COPY, null)).toEqual({ kind: "tenant" });
  });
});
