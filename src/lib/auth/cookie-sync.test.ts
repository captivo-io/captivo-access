import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "./tokens";

type Row = { id: string; tokenHash: string; expiresAt: Date; cookieDomain: string | null; mobile: boolean };
const h = vi.hoisted(() => ({ rows: [] as Row[], owners: {} as Record<string, string>, updates: [] as unknown[], tenant: "acme" }));
vi.mock("@/lib/db", () => ({
  db: {
    session: {
      findMany: async (q: { where: { tokenHash: { in: string[] } } }) => h.rows.filter((r) => q.where.tokenHash.in.includes(r.tokenHash)),
      update: async (q: unknown) => { h.updates.push(q); return {}; },
    },
  },
}));
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => h.tenant }));
vi.mock("@/lib/tenant/internal", () => ({ resolveTenantBySessionToken: async (hash: string) => h.owners[hash] ?? null }));
vi.mock("./session", () => ({ destroySession: vi.fn() }));
vi.mock("@/lib/support/session", () => ({ endSupportSessionByToken: vi.fn() }));
vi.mock("./oidc", () => ({ discover: vi.fn() }));

import { syncSessionCookies } from "./cookie-sync";

const HOUR = 3600_000;
const row = (id: string, token: string, cookieDomain: string | null, ttl = HOUR): Row => ({ id, tokenHash: sha256(token), expiresAt: new Date(Date.now() + ttl), cookieDomain, mobile: false });
const sync = (cookie: string, host = "acme.cloud.captivo.io") => syncSessionCookies({ cookieHeader: cookie, host, secure: true });
const DEL = (domain?: string) => `ca_session=; Path=/; ${domain ? `Domain=${domain}; ` : ""}Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`;

beforeEach(() => {
  h.rows = []; h.owners = {}; h.updates = []; h.tenant = "acme";
  vi.stubEnv("MULTI_TENANT", "1");
  vi.stubEnv("CONSOLE_DOMAIN", "cloud.captivo.io");
  vi.stubEnv("COOKIE_DOMAIN", ".cloud.captivo.io");
});
afterEach(() => vi.unstubAllEnvs());

describe("moving ca_session from the shared domain to the workspace's own", () => {
  it("a sign-in from before the change is set again on the workspace's domain, with the time it has left, and the old one deleted", async () => {
    h.rows = [row("s1", "tok-a", null)];
    const out = await sync("ca_session=tok-a");
    expect(out).toHaveLength(2);
    expect(out[0]).toMatch(/^ca_session=tok-a; Path=\/; Domain=\.acme\.cloud\.captivo\.io; Max-Age=(3599|3600); HttpOnly; Secure; SameSite=Lax$/);
    expect(out[1]).toBe(DEL(".cloud.captivo.io"));
    expect(h.updates).toEqual([{ where: { id: "s1" }, data: { cookieDomain: ".acme.cloud.captivo.io" } }]);
  });

  it("on the platform console it becomes host-only", async () => {
    h.tenant = "platform";
    h.rows = [row("p1", "tok-p", null)];
    const out = await sync("ca_session=tok-p", "platform.cloud.captivo.io");
    expect(out[0]).toMatch(/^ca_session=tok-p; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/);
    expect(out[1]).toBe(DEL(".cloud.captivo.io"));
  });

  it("already moved: nothing is set again; a leftover dead shared cookie is deleted", async () => {
    h.rows = [row("s1", "tok-a", ".acme.cloud.captivo.io")];
    expect(await sync("ca_session=tok-dead; ca_session=tok-a")).toEqual([DEL(".cloud.captivo.io")]);
    expect(h.updates).toEqual([]);
  });

  it("another workspace's sign-in on the shared domain is left for that workspace to move", async () => {
    h.rows = [row("s1", "tok-a", ".acme.cloud.captivo.io")];
    h.owners[sha256("tok-g")] = "globex";
    expect(await sync("ca_session=tok-g; ca_session=tok-a")).toEqual([]);
  });

  it("no live sign-in here: this host's cookies go, a dead shared one too", async () => {
    h.rows = [row("s1", "tok-old", ".acme.cloud.captivo.io", -1000)];
    expect(await sync("ca_session=tok-old")).toEqual([DEL(), DEL(".acme.cloud.captivo.io"), DEL(".cloud.captivo.io")]);
  });

  it("self-hosted has nothing to move", async () => {
    vi.stubEnv("MULTI_TENANT", "");
    vi.stubEnv("COOKIE_DOMAIN", ".access.acme.com");
    h.rows = [row("s1", "tok-a", null)];
    expect(await sync("ca_session=tok-a", "manager.access.acme.com")).toEqual([]);
  });
});
