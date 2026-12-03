// The back-channel receiver against a real Postgres, under RLS as the
// non-owner `app` role: a Captivo ID logout token sent to workspace A's console
// ends A's sign-in with that sid and nothing else (not A's other sign-in, not
// workspace B's sign-in with the same sid), writes the audit row, and the
// replay cache (LogoutTokenUse, tenant-scoped) refuses the same token again.
//
// Requires TEST_DATABASE_URL (owner connection, schema pushed, pre-push.sql and
// bootstrap.sql applied as in CI); SKIPPED otherwise. MUST run in its own
// vitest process (process-wide env, db module cache, mocked next/headers).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";

const OWNER_URL = process.env.TEST_DATABASE_URL;
const APP_PW = "rls_test_pw";
const ISS = "https://id.example.test";

function toAppUrl(owner: string): string {
  const u = new URL(owner);
  u.username = "app";
  u.password = APP_PW;
  return u.toString();
}

const sfx = crypto.randomUUID().slice(0, 8);
const A = { id: `bc-a-${sfx}`, slug: `bc-a-${sfx}`, user: `bc-ua-${sfx}` };
const B = { id: `bc-b-${sfx}`, slug: `bc-b-${sfx}`, user: `bc-ub-${sfx}` };

let mockHost = "";
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-host": mockHost, "x-forwarded-proto": "https" }),
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
}));
vi.mock("@/lib/auth/oidc", () => ({
  IDP_TIMEOUT_MS: 1000,
  discover: async () => ({ issuer: ISS, jwks_uri: `${ISS}/jwks` }),
}));

describe.skipIf(!OWNER_URL)("back-channel logout, under RLS", () => {
  let owner: PrismaClient;
  let POST: (req: Request) => Promise<Response>;
  let key: CryptoKey;

  const send = (slug: string, token: string) => {
    mockHost = `${slug}.example.test`;
    return POST(new Request(`https://${mockHost}/api/auth/oidc/backchannel`, {
      method: "POST",
      headers: { host: mockHost, "x-forwarded-host": mockHost, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ logout_token: token }).toString(),
    }));
  };
  const logoutToken = (sid: string, jti = crypto.randomUUID()) =>
    new SignJWT({ sid, jti, events: { "http://schemas.openid.net/event/backchannel-logout": {} } })
      .setProtectedHeader({ alg: "ES256", kid: "k1", typ: "logout+jwt" })
      .setIssuer(ISS).setAudience("captivo-access").setSubject("acct-1").setIssuedAt().setExpirationTime("2m")
      .sign(key);

  beforeAll(async () => {
    owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: OWNER_URL }) });
    process.env.MULTI_TENANT = "on";
    process.env.APP_DATABASE_URL = toAppUrl(OWNER_URL!);
    process.env.CONSOLE_DOMAIN = "example.test";
    process.env.MANAGER_PUBLIC_URL = "https://platform.example.test";
    process.env.ENCRYPTION_KEY = "0".repeat(64);
    process.env.CAPTIVO_DEPLOYMENT = "saas";
    process.env.CAPTIVO_ID_ISSUER = ISS;
    process.env.CAPTIVO_ID_CLIENT_ID = "captivo-access";
    process.env.CAPTIVO_ID_CLIENT_SECRET = "s3cret";
    delete process.env.DATAPLANE_SECRET; // no data plane here: the revocation is skipped
    delete (globalThis as { prismaBase?: unknown }).prismaBase;
    vi.resetModules();

    const kp = await generateKeyPair("ES256");
    key = kp.privateKey;
    const jwks = { keys: [{ ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) =>
      String(url) === `${ISS}/jwks` ? new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json" } }) : realFetch(url, init));

    for (const t of [A, B]) {
      await owner.$executeRawUnsafe(`INSERT INTO "Tenant"(id,slug,name,status) VALUES($1,$2,'Back-channel test','ACTIVE')`, t.id, t.slug);
      await owner.$executeRawUnsafe(`INSERT INTO "User"(id,"tenantId",email,name,role,status,"createdAt") VALUES($1,$2,$3,'T','ADMIN','ACTIVE',now())`, t.user, t.id, `${t.user}@example.test`);
    }
    const ins = (id: string, t: typeof A, sid: string) => owner.$executeRawUnsafe(
      `INSERT INTO "Session"(id,"tenantId","userId","tokenHash","expiresAt",idp,"idpIssuer","idpSub","idpSid")
       VALUES($1,$2,$3,$4,now() + interval '1 hour','captivo_id',$5,'acct-1',$6)`,
      id, t.id, t.user, `hash-${id}`, ISS, sid,
    );
    await ins(`${A.id}-1`, A, "sid-1");
    await ins(`${A.id}-2`, A, "sid-2");
    await ins(`${B.id}-1`, B, "sid-1");
    ({ POST } = await import("@/app/api/auth/oidc/backchannel/route"));
  });

  afterAll(async () => {
    if (!owner) return;
    for (const t of [A, B]) {
      for (const table of ["Session", "LogoutTokenUse", "AdminAuditEvent", "AuditChainState", "User"]) {
        await owner.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "tenantId" = $1`, t.id);
      }
      await owner.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, t.id);
    }
    await owner.$disconnect();
    vi.unstubAllGlobals();
    for (const k of ["MULTI_TENANT", "APP_DATABASE_URL", "CONSOLE_DOMAIN", "MANAGER_PUBLIC_URL", "ENCRYPTION_KEY", "CAPTIVO_DEPLOYMENT", "CAPTIVO_ID_ISSUER", "CAPTIVO_ID_CLIENT_ID", "CAPTIVO_ID_CLIENT_SECRET"]) delete process.env[k];
  });

  it("ends only workspace A's sign-in with that sid, and records it", async () => {
    const t = await logoutToken("sid-1");
    const res = await send(A.slug, t);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const left = (await owner.session.findMany({ where: { tenantId: { in: [A.id, B.id] } }, select: { id: true } })).map((r) => r.id).sort();
    expect(left).toEqual([`${A.id}-2`, `${B.id}-1`].sort());
    const audit = await owner.adminAuditEvent.findMany({ where: { tenantId: A.id, action: "auth.signed_out_at_idp" } });
    expect(audit).toHaveLength(1);
    expect(audit[0].summary).toBe("Signed out at Captivo ID");
    expect(await owner.logoutTokenUse.count({ where: { tenantId: A.id } })).toBe(1);

    // The same token again is a replay.
    expect((await send(A.slug, t)).status).toBe(400);
  });

  it("workspace B's sign-in ends only with a token sent to B's console", async () => {
    expect((await send(B.slug, await logoutToken("sid-1"))).status).toBe(200);
    expect(await owner.session.count({ where: { tenantId: B.id } })).toBe(0);
    expect(await owner.session.count({ where: { tenantId: A.id } })).toBe(1);
  });
});
