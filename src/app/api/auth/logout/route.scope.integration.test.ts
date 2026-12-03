// Sign-out and the cookie move against a real Postgres, under RLS as the
// non-owner `app` role: the sign-out ends only the request workspace's
// sign-in, recognises another workspace's sign-in on the old shared cookie
// domain through the SECURITY DEFINER resolver (and leaves that cookie
// alone), and sends a Captivo ID sign-in on to ID's end_session with this
// console's /login; the cookie move re-issues a pre-change sign-in on the
// workspace's own domain and records it on the row.
//
// Requires TEST_DATABASE_URL (owner connection, schema pushed, pre-push.sql and
// bootstrap.sql applied as in CI); SKIPPED otherwise. MUST run in its own
// vitest process (process-wide env, db module cache, mocked next/headers).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { NextRequest } from "next/server";
import { createHash } from "node:crypto";

const OWNER_URL = process.env.TEST_DATABASE_URL;
const APP_PW = "rls_test_pw";
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

function toAppUrl(owner: string): string {
  const u = new URL(owner);
  u.username = "app";
  u.password = APP_PW;
  return u.toString();
}

const sfx = crypto.randomUUID().slice(0, 8);
const A = { id: `so-a-${sfx}`, slug: `so-a-${sfx}`, user: `so-ua-${sfx}`, session: `so-sa-${sfx}`, token: `tok-a-${sfx}` };
const B = { id: `so-b-${sfx}`, slug: `so-b-${sfx}`, user: `so-ub-${sfx}`, session: `so-sb-${sfx}`, token: `tok-b-${sfx}` };

let mockHost = "";
let mockCookie = "";
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-host": mockHost, "x-forwarded-proto": "https", cookie: mockCookie }),
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
}));

function post(path: string, host: string, cookie: string): NextRequest {
  mockHost = host;
  mockCookie = cookie;
  return new NextRequest(`https://${host}${path}`, {
    method: "POST",
    headers: { host, "x-forwarded-host": host, "x-forwarded-proto": "https", cookie, "sec-fetch-site": "same-origin" },
  });
}

describe.skipIf(!OWNER_URL)("sign-out and the cookie move, under RLS", () => {
  let owner: PrismaClient;
  let logout: (req: NextRequest) => Promise<Response>;
  let sync: (req: NextRequest) => Promise<Response>;

  beforeAll(async () => {
    owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: OWNER_URL }) });
    process.env.MULTI_TENANT = "on";
    process.env.APP_DATABASE_URL = toAppUrl(OWNER_URL!);
    process.env.CONSOLE_DOMAIN = "example.test";
    process.env.COOKIE_DOMAIN = ".example.test";
    process.env.MANAGER_PUBLIC_URL = "https://platform.example.test";
    process.env.ENCRYPTION_KEY = "0".repeat(64);
    process.env.CAPTIVO_DEPLOYMENT = "saas";
    process.env.CAPTIVO_ID_ISSUER = "https://id.example.test";
    process.env.CAPTIVO_ID_CLIENT_ID = "captivo-access";
    process.env.CAPTIVO_ID_CLIENT_SECRET = "s3cret";
    delete process.env.DATAPLANE_SECRET; // no data plane here: the revocation is skipped
    delete (globalThis as { prismaBase?: unknown }).prismaBase;
    vi.resetModules();
    const { encrypt } = await import("@/lib/crypto");

    for (const t of [A, B]) {
      await owner.$executeRawUnsafe(`INSERT INTO "Tenant"(id,slug,name,status) VALUES($1,$2,'Sign-out test','ACTIVE')`, t.id, t.slug);
      await owner.$executeRawUnsafe(`INSERT INTO "User"(id,"tenantId",email,name,role,status,"createdAt") VALUES($1,$2,$3,'T','ADMIN','ACTIVE',now())`, t.user, t.id, `${t.user}@example.test`);
      // Signed in through Captivo ID before per-workspace cookie domains: no cookieDomain.
      await owner.$executeRawUnsafe(
        `INSERT INTO "Session"(id,"tenantId","userId","tokenHash","expiresAt",idp,"idpIssuer","idpSub","idpSid","idpIdToken")
         VALUES($1,$2,$3,$4,now() + interval '1 hour','captivo_id','https://id.example.test','sub-1','sid-1',$5)`,
        t.session, t.id, t.user, sha(t.token), encrypt(`idtoken-${t.slug}`),
      );
    }
    ({ POST: logout } = await import("@/app/api/auth/logout/route"));
    ({ POST: sync } = await import("@/app/api/auth/session/sync/route"));
  });

  afterAll(async () => {
    if (!owner) return;
    for (const t of [A, B]) {
      await owner.$executeRawUnsafe(`DELETE FROM "Session" WHERE "tenantId" = $1`, t.id);
      await owner.$executeRawUnsafe(`DELETE FROM "User" WHERE "tenantId" = $1`, t.id);
      await owner.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, t.id);
    }
    await owner.$disconnect();
    for (const k of ["MULTI_TENANT", "APP_DATABASE_URL", "CONSOLE_DOMAIN", "COOKIE_DOMAIN", "MANAGER_PUBLIC_URL", "ENCRYPTION_KEY", "CAPTIVO_DEPLOYMENT", "CAPTIVO_ID_ISSUER", "CAPTIVO_ID_CLIENT_ID", "CAPTIVO_ID_CLIENT_SECRET"]) delete process.env[k];
  });

  it("moves A's pre-change cookie to A's domain, leaving B's shared cookie in place", async () => {
    // The browser holds B's old shared-domain cookie and A's; A is the newer.
    const res = await sync(post("/api/auth/session/sync", `${A.slug}.example.test`, `ca_session=${B.token}; ca_session=${A.token}`));
    expect(res.status).toBe(204);
    const sc = res.headers.getSetCookie();
    expect(sc).toEqual([expect.stringMatching(new RegExp(`^ca_session=${A.token}; Path=/; Domain=\\.${A.slug}\\.example\\.test; Max-Age=\\d+; HttpOnly; Secure; SameSite=Lax$`))]);
    const row = await owner.session.findUnique({ where: { id: A.session }, select: { cookieDomain: true } });
    expect(row?.cookieDomain).toBe(`.${A.slug}.example.test`);
  });

  it("signs out of A only, through Captivo ID, without deleting B's shared cookie", async () => {
    const res = await logout(post("/api/auth/logout", `${A.slug}.example.test`, `ca_session=${B.token}; ca_session=${A.token}`));
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://id.example.test/session/end");
    expect(to.searchParams.get("post_logout_redirect_uri")).toBe(`https://${A.slug}.example.test/login`);
    expect(to.searchParams.get("id_token_hint")).toBe(`idtoken-${A.slug}`);
    expect(await owner.session.count({ where: { id: A.session } })).toBe(0);
    expect(await owner.session.count({ where: { id: B.session } })).toBe(1);
    const sc = res.headers.getSetCookie();
    expect(sc).toContain(`ca_session=; Path=/; Domain=.${A.slug}.example.test; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`);
    expect(sc.some((c) => c.includes("Domain=.example.test"))).toBe(false);
  });

  it("signing out of B deletes the shared cookie too", async () => {
    const res = await logout(post("/api/auth/logout", `${B.slug}.example.test`, `ca_session=${B.token}`));
    expect(res.status).toBe(303);
    expect(await owner.session.count({ where: { id: B.session } })).toBe(0);
    expect(res.headers.getSetCookie()).toContain("ca_session=; Path=/; Domain=.example.test; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax");
  });
});
