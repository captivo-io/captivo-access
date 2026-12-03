// Passkey sign-in and the one-identity-centre rule against a real Postgres,
// under RLS as the non-owner `app` role (lib/auth/id-linked.ts):
//  - workspace A belongs to a Captivo organisation and signs in with Captivo
//    ID: a member's passkey is refused, their passkeys and recovery app are
//    disabled (kept), the retirement is recorded once in A's audit chain;
//  - A's vendor without a Captivo account still signs in with a passkey;
//  - A's owner signs in with an emergency passkey: the session is marked and
//    ends within the hour, and the use is audited;
//  - workspace B has no organisation: the same kind of member signs in with a
//    passkey as before, and nothing of A's touched B.
//  - prisma/rls/captivo-sub.sql records the Captivo account of a user with a
//    live Captivo ID sign-in, once.
// The WebAuthn ceremony itself is stubbed: the signature check is not what is
// tested here.
//
// Requires TEST_DATABASE_URL (owner connection, schema pushed, pre-push.sql and
// bootstrap.sql applied as in CI); SKIPPED otherwise. MUST run in its own
// vitest process (process-wide env, db module cache, mocked next/headers).
import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { NextRequest } from "next/server";

const OWNER_URL = process.env.TEST_DATABASE_URL;
const APP_PW = "rls_test_pw";

function toAppUrl(owner: string): string {
  const u = new URL(owner);
  u.username = "app";
  u.password = APP_PW;
  return u.toString();
}

const sfx = crypto.randomUUID().slice(0, 8);
const A = { id: `lid-a-${sfx}`, slug: `lid-a-${sfx}` };
const B = { id: `lid-b-${sfx}`, slug: `lid-b-${sfx}` };
const U = {
  member: `lid-member-${sfx}`,
  vendor: `lid-vendor-${sfx}`,
  owner: `lid-owner-${sfx}`,
  bMember: `lid-bmember-${sfx}`,
};

let mockHost = "";
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-host": mockHost, "x-forwarded-proto": "https" }),
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {}, delete: () => {} }),
}));
vi.mock("@/lib/auth/challenge", () => ({ readChallenge: async () => "chal", clearChallenge: async () => {} }));
vi.mock("@/lib/auth/rp", () => ({ getRpId: () => "example.test", originMatchesRp: () => true, requestOrigin: () => "https://example.test" }));
vi.mock("@/lib/auth/webauthn", () => ({
  verifyAuthentication: async () => ({ verified: true, authenticationInfo: { newCounter: 5, userVerified: true, credentialBackedUp: false, credentialDeviceType: "singleDevice" } }),
}));

describe.skipIf(!OWNER_URL)("passkey sign-in and Captivo ID linkage, under RLS", () => {
  let owner: PrismaClient;
  let POST: (req: NextRequest) => Promise<Response>;

  const signIn = (slug: string, credentialId: string) => {
    mockHost = `${slug}.example.test`;
    return POST(new NextRequest(`https://${mockHost}/api/auth/authentication/verify`, {
      method: "POST",
      headers: { host: mockHost, "x-forwarded-host": mockHost, "content-type": "application/json", "x-real-ip": "203.0.113.7" },
      body: JSON.stringify({ response: { id: credentialId } }),
    }));
  };

  beforeAll(async () => {
    owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: OWNER_URL }) });
    process.env.MULTI_TENANT = "on";
    process.env.APP_DATABASE_URL = toAppUrl(OWNER_URL!);
    process.env.CONSOLE_DOMAIN = "example.test";
    process.env.MANAGER_PUBLIC_URL = "https://platform.example.test";
    process.env.ENCRYPTION_KEY = "0".repeat(64);
    process.env.CAPTIVO_DEPLOYMENT = "saas";
    process.env.CAPTIVO_ID_ISSUER = "https://id.example.test";
    process.env.CAPTIVO_ID_CLIENT_ID = "captivo-access";
    process.env.CAPTIVO_ID_CLIENT_SECRET = "s3cret";
    delete process.env.CAPTIVO_ID_SERVICE_SECRET; // no last-product report to the centre
    delete process.env.DATAPLANE_SECRET;
    delete (globalThis as { prismaBase?: unknown }).prismaBase;
    vi.resetModules();

    await owner.$executeRawUnsafe(`INSERT INTO "Tenant"(id,slug,name,status,"captivoOrgId") VALUES($1,$2,'Linked','ACTIVE',$3)`, A.id, A.slug, `org-${sfx}`);
    await owner.$executeRawUnsafe(`INSERT INTO "Tenant"(id,slug,name,status) VALUES($1,$2,'Not linked','ACTIVE')`, B.id, B.slug);
    const user = (id: string, t: string, role: string, centerRole: string | null) =>
      owner.$executeRawUnsafe(`INSERT INTO "User"(id,"tenantId",email,name,role,status,"centerRole","createdAt") VALUES($1,$2,$3,'T',$4::"Role",'ACTIVE',$5,now())`, id, t, `${id}@example.test`, role, centerRole);
    await user(U.member, A.id, "STAFF", "MEMBER");
    await user(U.vendor, A.id, "VENDOR", null);
    await user(U.owner, A.id, "ADMIN", "OWNER");
    await user(U.bMember, B.id, "STAFF", "MEMBER");
    const key = (id: string, t: string, userId: string, emergency = false) =>
      owner.$executeRawUnsafe(`INSERT INTO "Passkey"(id,"tenantId","userId","credentialId","publicKey",transports,label,emergency) VALUES($1,$2,$3,$1,'\\x01'::bytea,'{}','Key',$4)`, id, t, userId, emergency);
    await key(`cred-member-${sfx}`, A.id, U.member);
    await key(`cred-member2-${sfx}`, A.id, U.member);
    await key(`cred-vendor-${sfx}`, A.id, U.vendor);
    await key(`cred-owner-${sfx}`, A.id, U.owner);
    await key(`cred-owner-emg-${sfx}`, A.id, U.owner, true);
    await key(`cred-bmember-${sfx}`, B.id, U.bMember);
    await owner.$executeRawUnsafe(`INSERT INTO "TotpSecret"("userId","tenantId",secret,"confirmedAt") VALUES($1,$2,'enc',now())`, U.member, A.id);

    ({ POST } = await import("@/app/api/auth/authentication/verify/route"));
  });

  afterAll(async () => {
    if (!owner) return;
    for (const t of [A, B]) {
      for (const table of ["Session", "Passkey", "TotpSecret", "AdminAuditEvent", "AuditChainState", "User"]) {
        await owner.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "tenantId" = $1`, t.id);
      }
      await owner.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, t.id);
    }
    await owner.$disconnect();
    for (const k of ["MULTI_TENANT", "APP_DATABASE_URL", "CONSOLE_DOMAIN", "MANAGER_PUBLIC_URL", "ENCRYPTION_KEY", "CAPTIVO_DEPLOYMENT", "CAPTIVO_ID_ISSUER", "CAPTIVO_ID_CLIENT_ID", "CAPTIVO_ID_CLIENT_SECRET"]) delete process.env[k];
  });

  it("refuses a linked member's passkey and disables, not deletes, their local sign-in, once", async () => {
    const res = await signIn(A.slug, `cred-member-${sfx}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "use_captivo" });
    expect(await owner.session.count({ where: { userId: U.member } })).toBe(0);
    const keys = await owner.passkey.findMany({ where: { userId: U.member }, select: { disabledAt: true } });
    expect(keys).toHaveLength(2);
    expect(keys.every((k) => k.disabledAt !== null)).toBe(true);
    expect((await owner.totpSecret.findUnique({ where: { userId: U.member } }))?.disabledAt).not.toBeNull();
    expect((await owner.user.findUnique({ where: { id: U.member } }))?.localSignInRetiredAt).not.toBeNull();

    // A second attempt is refused and audited again, but retired (and mailed) only once.
    expect((await signIn(A.slug, `cred-member2-${sfx}`)).status).toBe(403);
    expect(await owner.adminAuditEvent.count({ where: { tenantId: A.id, action: "auth.local_sign_in_disabled" } })).toBe(1);
    expect(await owner.adminAuditEvent.count({ where: { tenantId: A.id, action: "auth.sign_in_failed", targetId: U.member } })).toBe(2);
  });

  it("a vendor without a Captivo account still signs in with a passkey", async () => {
    expect((await signIn(A.slug, `cred-vendor-${sfx}`)).status).toBe(200);
    const s = await owner.session.findFirst({ where: { userId: U.vendor } });
    expect(s?.emergency).toBe(false);
  });

  it("an owner's ordinary passkey is refused; their emergency passkey opens a marked one-hour session", async () => {
    expect((await signIn(A.slug, `cred-owner-${sfx}`)).status).toBe(403);
    // The emergency passkey was not disabled with the others.
    expect((await owner.passkey.findUnique({ where: { tenantId_credentialId: { tenantId: A.id, credentialId: `cred-owner-emg-${sfx}` } } }))?.disabledAt).toBeNull();

    const res = await signIn(A.slug, `cred-owner-emg-${sfx}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, emergency: true });
    const s = await owner.session.findFirst({ where: { userId: U.owner } });
    expect(s?.emergency).toBe(true);
    expect(s!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000 + 5_000);
    expect(await owner.adminAuditEvent.count({ where: { tenantId: A.id, action: "auth.emergency_sign_in" } })).toBe(1);
  });

  it("a workspace without an organisation is unchanged, and A's rule never reached it", async () => {
    expect((await signIn(B.slug, `cred-bmember-${sfx}`)).status).toBe(200);
    expect(await owner.passkey.count({ where: { tenantId: B.id, disabledAt: { not: null } } })).toBe(0);
    expect(await owner.adminAuditEvent.count({ where: { tenantId: B.id, action: "auth.local_sign_in_disabled" } })).toBe(0);
  });

  it("captivo-sub.sql records the Captivo account of a user with a live Captivo ID sign-in, once", async () => {
    await owner.$executeRawUnsafe(
      `INSERT INTO "Session"(id,"tenantId","userId","tokenHash","expiresAt",idp,"idpSub") VALUES($1,$2,$3,$1,now() + interval '1 hour','captivo_id','acct-v')`,
      `lid-s-${sfx}`, A.id, U.vendor,
    );
    const sql = readFileSync("prisma/rls/captivo-sub.sql", "utf8");
    await owner.$executeRawUnsafe(sql);
    expect((await owner.user.findUnique({ where: { id: U.vendor } }))?.captivoSub).toBe("acct-v");
    await owner.$executeRawUnsafe(`UPDATE "User" SET "captivoSub" = 'acct-later' WHERE id = $1`, U.vendor);
    await owner.$executeRawUnsafe(sql);
    expect((await owner.user.findUnique({ where: { id: U.vendor } }))?.captivoSub).toBe("acct-later");

    // From now on the vendor has a Captivo identity on a linked workspace.
    expect((await signIn(A.slug, `cred-vendor-${sfx}`)).status).toBe(403);
  });
});
