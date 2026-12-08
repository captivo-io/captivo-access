import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { sha256 } from "@/lib/auth/tokens";

type Row = { tokenHash: string; idp: string | null; idpIssuer: string | null; idpIdToken: string | null; mobile: boolean };
const h = vi.hoisted(() => ({
  rows: [] as Row[],
  tenant: "acme",
  owners: {} as Record<string, string>,
  oidc: null as null | { enabled: boolean; issuer: string; clientId: string; signOutAtProvider: boolean },
  disc: { issuer: "https://login.acme.test", end_session_endpoint: "https://login.acme.test/logout" } as { issuer: string; end_session_endpoint?: string },
  destroyed: [] as string[],
  supportEnded: [] as string[],
  fail: false,
}));
vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (f: unknown) => f }));
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => h.tenant }));
vi.mock("@/lib/auth/cookies", () => ({ cookieSecure: async () => true }));
vi.mock("@/lib/crypto", () => ({ decrypt: (s: string) => s.replace(/^enc:/, "") }));
vi.mock("@/lib/db", () => ({
  db: {
    session: {
      findMany: async (q: { where: { tokenHash: { in: string[] } } }) => {
        if (h.fail) throw new Error("db down");
        return h.rows.filter((r) => q.where.tokenHash.in.includes(r.tokenHash));
      },
    },
    oidcConfig: { findUnique: async () => h.oidc },
  },
}));
vi.mock("@/lib/auth/session", () => ({ destroySession: async (t: string) => { h.destroyed.push(t); } }));
vi.mock("@/lib/support/session", () => ({ endSupportSessionByToken: async (t: string) => { h.supportEnded.push(t); return true; } }));
vi.mock("@/lib/tenant/internal", () => ({ resolveTenantBySessionToken: async (hash: string) => h.owners[hash] ?? null }));
vi.mock("@/lib/auth/oidc", () => ({ discover: async () => h.disc }));

import { POST } from "./route";

const DEL = (name: string, domain?: string) =>
  `${name}=; Path=/; ${domain ? `Domain=${domain}; ` : ""}Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`;

function req(host: string, cookie: string, init: { accept?: string; site?: string; origin?: string } = {}) {
  const headers: Record<string, string> = { host, "x-forwarded-proto": "https", cookie };
  if (init.accept) headers.accept = init.accept;
  if (init.site) headers["sec-fetch-site"] = init.site;
  if (init.origin) headers.origin = init.origin;
  return new NextRequest(`https://${host}/api/auth/logout`, { method: "POST", headers });
}
const setCookies = (r: Response) => r.headers.getSetCookie();

function cloud() {
  vi.stubEnv("MULTI_TENANT", "1");
  vi.stubEnv("CONSOLE_DOMAIN", "cloud.captivo.io");
  vi.stubEnv("COOKIE_DOMAIN", ".cloud.captivo.io");
  vi.stubEnv("MANAGER_PUBLIC_URL", "https://platform.cloud.captivo.io");
  vi.stubEnv("CAPTIVO_DEPLOYMENT", "saas");
  vi.stubEnv("CAPTIVO_ID_ISSUER", "https://id.captivo.io");
  vi.stubEnv("CAPTIVO_ID_CLIENT_ID", "captivo-access");
  vi.stubEnv("CAPTIVO_ID_CLIENT_SECRET", "s3cret");
}
const row = (token: string, idp: string | null, extra: Partial<Row> = {}): Row => ({
  tokenHash: sha256(token), idp, idpIssuer: idp === "captivo_id" ? "https://id.captivo.io" : idp ? "https://login.acme.test" : null,
  idpIdToken: idp ? `enc:idtok-${token}` : null, mobile: false, ...extra,
});

beforeEach(() => {
  h.rows = []; h.tenant = "acme"; h.owners = {}; h.oidc = null; h.destroyed = []; h.supportEnded = []; h.fail = false;
  h.disc = { issuer: "https://login.acme.test", end_session_endpoint: "https://login.acme.test/logout" };
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/auth/logout on a Cloud workspace", () => {
  beforeEach(cloud);

  it("a sign-in through Captivo ID ends here and goes on to Captivo ID's sign-out, back to this console's /login", async () => {
    h.rows = [row("tok-a", "captivo_id")];
    const r = await POST(req("acme.cloud.captivo.io", "ca_session=tok-a"));
    expect(r.status).toBe(303);
    const to = new URL(r.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://id.captivo.io/session/end");
    expect(to.searchParams.get("client_id")).toBe("captivo-access");
    expect(to.searchParams.get("post_logout_redirect_uri")).toBe("https://acme.cloud.captivo.io/login");
    expect(to.searchParams.get("id_token_hint")).toBe("idtok-tok-a");
    expect(h.destroyed).toEqual(["tok-a"]);
    // No Clear-Site-Data: the console's pages are already no-store, and a
    // browser clearing a large cache holds the answer -- the redirect to
    // Captivo ID's sign-out -- until it is done.
    expect(r.headers.get("clear-site-data")).toBeNull();
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(setCookies(r)).toEqual([
      DEL("ca_session"),
      DEL("ca_session", ".acme.cloud.captivo.io"),
      DEL("ca_session", ".cloud.captivo.io"),
      DEL("ca_support"),
      DEL("ca_support", ".acme.cloud.captivo.io"),
      DEL("ca_challenge"),
      DEL("ca_recover"),
    ]);
  });

  it("the platform console: same rules, its own host-only cookie and its own /login", async () => {
    h.tenant = "platform";
    h.rows = [row("tok-p", "captivo_id")];
    const r = await POST(req("platform.cloud.captivo.io", "ca_session=tok-p"));
    const to = new URL(r.headers.get("location")!);
    expect(to.searchParams.get("post_logout_redirect_uri")).toBe("https://platform.cloud.captivo.io/login");
    expect(setCookies(r).filter((c) => c.startsWith("ca_session="))).toEqual([DEL("ca_session"), DEL("ca_session", ".cloud.captivo.io")]);
  });

  it("a passkey sign-in stays local", async () => {
    h.rows = [row("tok-a", null)];
    const r = await POST(req("acme.cloud.captivo.io", "ca_session=tok-a"));
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("https://acme.cloud.captivo.io/login");
  });

  it("on Cloud a workspace's own provider is never signed out at (single sign-on is Captivo ID's, 2.101.0)", async () => {
    h.oidc = { enabled: true, issuer: "https://login.acme.test", clientId: "acme-client", signOutAtProvider: true };
    h.rows = [row("tok-a", "oidc")];
    expect((await POST(req("acme.cloud.captivo.io", "ca_session=tok-a"))).headers.get("location")).toBe("https://acme.cloud.captivo.io/login");
  });

  it("without Captivo ID, a sign-in through the workspace's own provider goes to its end_session_endpoint", async () => {
    vi.stubEnv("CAPTIVO_ID_ISSUER", "");
    h.oidc = { enabled: true, issuer: "https://login.acme.test", clientId: "acme-client", signOutAtProvider: true };
    h.rows = [row("tok-a", "oidc")];
    const to = new URL((await POST(req("acme.cloud.captivo.io", "ca_session=tok-a"))).headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://login.acme.test/logout");
    expect(to.searchParams.get("client_id")).toBe("acme-client");
    expect(to.searchParams.get("post_logout_redirect_uri")).toBe("https://acme.cloud.captivo.io/login");
    expect(to.searchParams.get("id_token_hint")).toBe("idtok-tok-a");
  });

  it("stays local when the workspace turned that off, the provider names no sign-out, or the provider changed", async () => {
    vi.stubEnv("CAPTIVO_ID_ISSUER", "");
    h.rows = [row("tok-a", "oidc")];
    h.oidc = { enabled: true, issuer: "https://login.acme.test", clientId: "acme-client", signOutAtProvider: false };
    expect((await POST(req("acme.cloud.captivo.io", "ca_session=tok-a"))).headers.get("location")).toBe("https://acme.cloud.captivo.io/login");
    h.oidc.signOutAtProvider = true;
    h.disc = { issuer: "https://login.acme.test" };
    expect((await POST(req("acme.cloud.captivo.io", "ca_session=tok-a"))).headers.get("location")).toBe("https://acme.cloud.captivo.io/login");
    h.disc = { issuer: "https://other.idp.test", end_session_endpoint: "https://other.idp.test/logout" };
    expect((await POST(req("acme.cloud.captivo.io", "ca_session=tok-a"))).headers.get("location")).toBe("https://acme.cloud.captivo.io/login");
  });

  it("keeps the shared-domain cookie when it is another workspace's sign-in, and ends only this one", async () => {
    h.rows = [row("tok-a", null)];
    h.owners[sha256("tok-g")] = "globex";
    const r = await POST(req("acme.cloud.captivo.io", "ca_session=tok-g; ca_session=tok-a"));
    expect(h.destroyed).toEqual(["tok-a"]);
    expect(setCookies(r).some((c) => c.includes("Domain=.cloud.captivo.io"))).toBe(false);
    expect(setCookies(r)).toContain(DEL("ca_session", ".acme.cloud.captivo.io"));
  });

  it("a dead shared-domain cookie is deleted", async () => {
    const r = await POST(req("acme.cloud.captivo.io", "ca_session=tok-dead"));
    expect(h.destroyed).toEqual([]);
    expect(setCookies(r)).toContain(DEL("ca_session", ".cloud.captivo.io"));
  });

  it("ends a support session on this host too", async () => {
    await POST(req("acme.cloud.captivo.io", "ca_support=sup-1"));
    expect(h.supportEnded).toEqual(["sup-1"]);
  });

  it("answers the sign-out button with JSON: where to go next, and the same cookies", async () => {
    h.rows = [row("tok-a", "captivo_id")];
    const r = await POST(req("acme.cloud.captivo.io", "ca_session=tok-a", { accept: "application/json" }));
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.ok).toBe(true);
    expect(body.redirect).toMatch(/^https:\/\/id\.captivo\.io\/session\/end\?/);
    expect(setCookies(r)).toContain(DEL("ca_session", ".acme.cloud.captivo.io"));
  });

  it("a failure is a failure: 500, nothing cleared", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.fail = true;
    const j = await POST(req("acme.cloud.captivo.io", "ca_session=tok-a", { accept: "application/json" }));
    expect(j.status).toBe(500);
    expect(await j.json()).toEqual({ error: "signout_failed" });
    expect(setCookies(j)).toEqual([]);
    const page = await POST(req("acme.cloud.captivo.io", "ca_session=tok-a"));
    expect(page.status).toBe(500);
    expect(await page.text()).toContain("You are not signed out yet");
    expect(setCookies(page)).toEqual([]);
  });

  it("refuses a cross-site form", async () => {
    h.rows = [row("tok-a", null)];
    expect((await POST(req("acme.cloud.captivo.io", "ca_session=tok-a", { site: "cross-site" }))).status).toBe(403);
    expect((await POST(req("acme.cloud.captivo.io", "ca_session=tok-a", { origin: "https://evil.example" }))).status).toBe(403);
    expect(h.destroyed).toEqual([]);
    expect((await POST(req("acme.cloud.captivo.io", "ca_session=tok-a", { site: "same-origin", origin: "https://acme.cloud.captivo.io" }))).status).toBe(303);
  });
});

describe("POST /api/auth/logout self-hosted", () => {
  beforeEach(() => {
    vi.stubEnv("MULTI_TENANT", "");
    vi.stubEnv("COOKIE_DOMAIN", ".access.acme.com");
    vi.stubEnv("MANAGER_PUBLIC_URL", "https://manager.access.acme.com");
    // Copied from the hosted compose by accident: still no Captivo ID.
    vi.stubEnv("CAPTIVO_ID_ISSUER", "https://id.captivo.io");
    vi.stubEnv("CAPTIVO_ID_CLIENT_ID", "captivo-access");
    vi.stubEnv("CAPTIVO_ID_CLIENT_SECRET", "s3cret");
  });

  it("without Captivo ID never goes there: local sign-out, /login, COOKIE_DOMAIN and host-only cleared", async () => {
    h.rows = [row("tok-s", "captivo_id")];
    const r = await POST(req("manager.access.acme.com", "ca_session=tok-s"));
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("https://manager.access.acme.com/login");
    expect(h.destroyed).toEqual(["tok-s"]);
    expect(setCookies(r).filter((c) => c.startsWith("ca_session="))).toEqual([DEL("ca_session"), DEL("ca_session", ".access.acme.com")]);
  });

  it("with its own provider it signs out there", async () => {
    h.oidc = { enabled: true, issuer: "https://login.acme.test", clientId: "acme-client", signOutAtProvider: true };
    h.rows = [row("tok-s", "oidc")];
    const to = new URL((await POST(req("manager.access.acme.com", "ca_session=tok-s"))).headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://login.acme.test/logout");
    expect(to.searchParams.get("post_logout_redirect_uri")).toBe("https://manager.access.acme.com/login");
  });
});
