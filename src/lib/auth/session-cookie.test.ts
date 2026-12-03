import { afterEach, describe, expect, it, vi } from "vitest";
import { cookieValues, expireCookieHeaders, serializeCookie, sessionCookieScope, signOutCookieHeaders } from "./session-cookie";

function cloud() {
  vi.stubEnv("MULTI_TENANT", "1");
  vi.stubEnv("CONSOLE_DOMAIN", "cloud.captivo.io");
  vi.stubEnv("COOKIE_DOMAIN", ".cloud.captivo.io");
}

afterEach(() => vi.unstubAllEnvs());

describe("where ca_session lives", () => {
  it("self-hosted keeps COOKIE_DOMAIN, or host-only without it, and has nothing to move", () => {
    vi.stubEnv("MULTI_TENANT", "");
    vi.stubEnv("COOKIE_DOMAIN", ".access.acme.com");
    expect(sessionCookieScope("manager.access.acme.com")).toEqual({ domain: ".access.acme.com", legacyDomains: [] });
    vi.stubEnv("COOKIE_DOMAIN", "");
    expect(sessionCookieScope("localhost:3100")).toEqual({ domain: undefined, legacyDomains: [] });
  });

  it("a Cloud workspace console gets its own domain, which covers its app hosts", () => {
    cloud();
    const s = sessionCookieScope("acme.cloud.captivo.io");
    expect(s).toEqual({ domain: ".acme.cloud.captivo.io", legacyDomains: [".cloud.captivo.io"] });
    // wiki.acme.cloud.captivo.io (lib/site/host-suffix.ts) domain-matches it; globex's hosts do not.
    expect("wiki.acme.cloud.captivo.io".endsWith(s.domain!)).toBe(true);
    expect("globex.cloud.captivo.io".endsWith(s.domain!)).toBe(false);
    expect(sessionCookieScope("ACME.cloud.captivo.io:443").domain).toBe(".acme.cloud.captivo.io");
  });

  it("the platform console gets a host-only cookie", () => {
    cloud();
    expect(sessionCookieScope("platform.cloud.captivo.io")).toEqual({ domain: undefined, legacyDomains: [".cloud.captivo.io"] });
  });
});

describe("reading the Cookie header", () => {
  it("returns every value of the name, in order, decoded, without repeats", () => {
    expect(cookieValues("a=1; ca_session=old; x=ca_session; ca_session=new%2Btok; ca_session=old", "ca_session")).toEqual(["old", "new+tok"]);
    expect(cookieValues(null, "ca_session")).toEqual([]);
    expect(cookieValues("ca_session=", "ca_session")).toEqual([]);
  });
});

describe("Set-Cookie headers", () => {
  it("sets a cookie with its Domain, lifetime and flags", () => {
    expect(serializeCookie("ca_session", "tok", { domain: ".acme.cloud.captivo.io", maxAge: 3600.7, secure: true })).toBe(
      "ca_session=tok; Path=/; Domain=.acme.cloud.captivo.io; Max-Age=3600; HttpOnly; Secure; SameSite=Lax",
    );
  });

  it("deletes host-only and on each domain, once each", () => {
    expect(expireCookieHeaders("ca_session", [".a.example", ".A.example", undefined], false)).toEqual([
      "ca_session=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax",
      "ca_session=; Path=/; Domain=.a.example; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax",
    ]);
  });

  it("a sign-out on a Cloud workspace clears every auth cookie where it was set: its domain, the old shared one and host-only", () => {
    cloud();
    const del = (name: string, domain?: string) =>
      `${name}=; Path=/; ${domain ? `Domain=${domain}; ` : ""}Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`;
    expect(signOutCookieHeaders(sessionCookieScope("acme.cloud.captivo.io"), true)).toEqual([
      del("ca_session"),
      del("ca_session", ".acme.cloud.captivo.io"),
      del("ca_session", ".cloud.captivo.io"),
      del("ca_support"),
      del("ca_support", ".acme.cloud.captivo.io"),
      del("ca_challenge"),
      del("ca_recover"),
    ]);
  });

  it("leaves the shared domain alone when it holds another workspace's sign-in", () => {
    cloud();
    const h = signOutCookieHeaders(sessionCookieScope("acme.cloud.captivo.io"), true, { keepLegacy: true });
    expect(h.some((x) => x.includes("Domain=.cloud.captivo.io"))).toBe(false);
    expect(h.some((x) => x.startsWith("ca_session=;") && x.includes("Domain=.acme.cloud.captivo.io"))).toBe(true);
  });

  it("self-hosted deletes on COOKIE_DOMAIN and host-only", () => {
    vi.stubEnv("COOKIE_DOMAIN", ".access.acme.com");
    const h = signOutCookieHeaders(sessionCookieScope("manager.access.acme.com"), true).filter((x) => x.startsWith("ca_session="));
    expect(h).toEqual([
      "ca_session=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax",
      "ca_session=; Path=/; Domain=.access.acme.com; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax",
    ]);
  });
});
