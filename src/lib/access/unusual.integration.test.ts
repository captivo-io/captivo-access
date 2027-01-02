// Unusual access, through the access log's own endpoint and against a real
// Postgres with RLS: told once, only where the workspace turned it on, never
// about agents or another workspace's people, and the log is written either way.
//
// Requires TEST_DATABASE_URL (owner connection, schema pushed, bootstrap.sql
// applied with app_password=rls_test_pw); SKIPPED otherwise.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const OWNER_URL = process.env.TEST_DATABASE_URL;
const sfx = crypto.randomUUID().slice(0, 8);
const A = { id: `ua-a-${sfx}`, slug: `ua-a-${sfx}` }, B = { id: `ua-b-${sfx}`, slug: `ua-b-${sfx}` };
const v = `ua-v-${sfx}`, bot = `ua-bot-${sfx}`, other = `ua-o-${sfx}`;
const crm = `ua-crm-${sfx}`, files = `ua-files-${sfx}`, theirs = `ua-their-${sfx}`;
const DAY = 86_400_000;

const sent: { to: string | string[]; subject: string; text: string }[] = [];
const posted: { body: Record<string, unknown> }[] = [];
vi.mock("@/lib/email/mailer", () => ({ sendMail: async (m: (typeof sent)[number]) => { sent.push(m); return { sent: true }; }, getAdminEmails: async () => ["admin@a.test"] }));
const revoked: unknown[] = [];
vi.mock("@/lib/gateway/ticket-revoke", () => ({ revokeTickets: async (s: unknown) => { revoked.push(s); } }));
let host = "";
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host }), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/net/guarded-fetch", async (orig) => ({
  ...(await orig<typeof import("@/lib/net/guarded-fetch")>()),
  tenantFetch: async (_: string, init: { body: string }) => { posted.push({ body: JSON.parse(init.body) }); return new Response("ok"); },
}));

describe.skipIf(!OWNER_URL)("unusual access", () => {
  let owner: PrismaClient;
  let POST: (r: Request) => Promise<Response>;
  let tell: typeof import("./unusual-tell").tellUnusual;
  const open = (userId: string, siteId: string, clientIp: string, at = new Date()) => ({ userId, siteId, clientIp, timestamp: at.toISOString(), decision: "ALLOW", reason: "session_open", host: "crm", method: "GET", path: "/", status: 101 });
  const log = async (events: unknown[]) => {
    const r = await POST(new Request("http://x/api/internal/audit/log", { method: "POST", headers: { "content-type": "application/json", "x-dataplane-secret": "s".repeat(40) }, body: JSON.stringify({ events }) }));
    expect(r.status).toBe(200);
    return r.json();
  };
  const bells = async (t = A.id) => owner.$queryRawUnsafe<{ siteName: string; detail: string }[]>(`SELECT "siteName", detail FROM "Notification" WHERE "tenantId" = $1 AND type = 'unusual_access' ORDER BY "createdAt"`, t);
  let notMe: (r: Request) => Promise<Response>;
  const sayNotMe = (r: Request, slug: string) => { host = `${slug}.example.test`; return notMe(r); };
  const settle = () => new Promise((r) => setTimeout(r, 400));
  // The settings are kept for a few seconds; a change through the console drops them.
  const fresh = async (t: string) => {
    const [{ withTenant }, { getPlatformSettingsFresh }] = await Promise.all([import("@/lib/tenant/scope"), import("@/lib/settings/platform")]);
    await withTenant(t, () => getPlatformSettingsFresh());
  };
  const turn = async (t: string, on: boolean) => { await put(t, on); await fresh(t); };
  const put = (t: string, on: boolean) => owner.$executeRawUnsafe(`INSERT INTO "PlatformSettings"("tenantId","notifyUnusualAccess","notificationWebhookUrl","webhookAccessRequests","updatedAt") VALUES($1,$2,'https://hooks.example.test/x',false,now()) ON CONFLICT ("tenantId") DO UPDATE SET "notifyUnusualAccess" = $2`, t, on);

  beforeAll(async () => {
    owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: OWNER_URL }) });
    for (const t of [A, B]) {
      await owner.$executeRawUnsafe(`INSERT INTO "Tenant"(id,slug,name,status) VALUES($1,$2,'U','ACTIVE')`, t.id, t.slug);
      await owner.$executeRawUnsafe(`INSERT INTO "Connector"(id,"tenantId",name,"tokenHash",status) VALUES($1,$2,'c',$1,'ONLINE')`, `c-${t.id}`, t.id);
    }
    for (const [id, t] of [[v, A.id], [bot, A.id], [other, B.id]]) await owner.$executeRawUnsafe(`INSERT INTO "User"(id,"tenantId",email,name,role,status) VALUES($1,$2,$3,'Vera','VENDOR','ACTIVE')`, id, t, `${id}@a.test`);
    await owner.$executeRawUnsafe(`INSERT INTO "ApiToken"(id,"tenantId",name,"tokenHash",prefix,"userId","createdById","expiresAt") VALUES($1,$2,'ci',$1,'x',$3,$3,now()+interval '9 days')`, `tk-${sfx}`, A.id, bot).catch((e) => { throw new Error(`token: ${e.message}`); });
    for (const [s, n, t] of [[crm, "CRM", A.id], [files, "Files", A.id], [theirs, "Other", B.id]]) await owner.$executeRawUnsafe(`INSERT INTO "Site"(id,"tenantId","connectorId",name,"accessMode") VALUES($1,$2,$3,$4,'GATEWAY')`, s, t, `c-${t}`, n);
    process.env.MULTI_TENANT = "on";
    const x = new URL(OWNER_URL!); x.username = "app"; x.password = "rls_test_pw";
    process.env.APP_DATABASE_URL = x.toString();
    process.env.ENCRYPTION_KEY = "0".repeat(64);
    process.env.DATAPLANE_SECRET = "s".repeat(40);
    process.env.ACCESS_DOMAIN = "example.test";
    process.env.SESSION_SECRET = "t".repeat(40);
    delete (globalThis as { prismaBase?: unknown }).prismaBase;
    vi.resetModules();
    ({ POST } = (await import("@/app/api/internal/audit/log/route")) as unknown as { POST: typeof POST });
    ({ POST: notMe } = (await import("@/app/api/auth/not-me/route")) as unknown as { POST: typeof notMe });
    ({ tellUnusual: tell } = await import("./unusual-tell"));
    // Every hour of the day is usual here, so that the time the tests run at does not matter.
    for (const [u, s] of [[v, crm], [bot, crm], [other, theirs]]) await log(Array.from({ length: 24 }, (_, i) => open(u, s, "203.0.113.5", new Date(Date.now() - 20 * DAY + i * 17 * 3_600_000))));
    for (const t of [A, B]) await turn(t.id, true);
  });
  beforeEach(() => { sent.length = 0; posted.length = 0; });
  afterAll(async () => {
    for (const t of [A, B]) await owner.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, t.id);
    await owner.$disconnect();
    for (const k of ["MULTI_TENANT", "APP_DATABASE_URL", "ENCRYPTION_KEY", "ACCESS_DOMAIN", "DATAPLANE_SECRET", "SESSION_SECRET"]) delete process.env[k];
  });

  it("is quiet about the usual network, and where it is off", async () => {
    await log([open(v, files, "203.0.9.9")]);
    await turn(A.id, false);
    await log([open(v, crm, "192.0.2.1")]);
    await settle();
    await turn(A.id, true);
    expect(await bells()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("tells once of a new network, by mail, in the bell and in the audit log", async () => {
    await log([open(v, crm, "198.51.100.7"), open(v, files, "198.51.100.7", new Date(Date.now() + 5)), { ...open(v, crm, "198.51.100.7"), reason: "session_close 1m" }]);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await log([open(v, crm, "198.51.77.1")]);
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: ["admin@a.test"], subject: "Unusual access: Vera on CRM" });
    expect(sent[0].text).toContain("from 198.51.100.7");
    expect(sent[0].text).not.toContain("first time on this resource");
    expect(await bells()).toEqual([{ siteName: "CRM", detail: "Vera from 198.51.100.7. Their network is not in their access records of the last 90 days." }]);
    const audit = await owner.$queryRawUnsafe<{ actorId: string; summary: string }[]>(`SELECT "actorId", summary FROM "AdminAuditEvent" WHERE "tenantId" = $1 AND action = 'access.unusual'`, A.id);
    expect(audit).toHaveLength(1);
    expect(audit[0].actorId).toBe("system");
    // It names a person: the webhook gets it only where access requests go there.
    expect(posted).toEqual([]);
  });

  it("posts to the webhook where access requests go there", async () => {
    await owner.$executeRawUnsafe(`UPDATE "PlatformSettings" SET "webhookAccessRequests" = true WHERE "tenantId" = $1`, A.id);
    await fresh(A.id);
    await log([open(v, crm, "100.64.0.1")]);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].body).toMatchObject({ event: "unusual_access", ip: "100.64.0.1", site: "CRM" });
  });

  it("asks the person too where that is on; 'not me' ends their sign-ins and tells the admins once", async () => {
    await owner.$executeRawUnsafe(`UPDATE "PlatformSettings" SET "notifyUnusualPerson" = true WHERE "tenantId" = $1`, A.id);
    await fresh(A.id);
    for (const [id, u, t] of [["s1", v, A.id], ["s2", bot, A.id], ["s3", other, B.id]]) await owner.$executeRawUnsafe(`INSERT INTO "Session"(id,"tenantId","userId","tokenHash","expiresAt") VALUES($1,$2,$3,$1,now()+interval '1 day')`, `${id}-${sfx}`, t, u);
    await log([open(v, crm, "172.99.1.1")]);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const mail = sent.find((m) => m.to === `${v}@a.test`)!;
    expect(mail.subject).toBe("Was this you? Connection to CRM");
    const token = /https:\/\/\S+\/not-me\/(\S+)/.exec(mail.text)![1];
    sent.length = 0; posted.length = 0;

    const say = async (slug: string, tok: string) => (await sayNotMe(new Request("http://x/api/auth/not-me", { method: "POST", body: JSON.stringify({ token: tok }) }), slug)).status;
    const signIns = async () => (await owner.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "Session" WHERE id LIKE $1 ORDER BY id`, `%-${sfx}`)).map((r) => r.id.slice(0, 2));
    // Another workspace's host, a broken link and the mail alone do nothing.
    expect(await say(B.slug, token)).toBe(410);
    expect(await say(A.slug, token.slice(0, -2))).toBe(410);
    expect(await signIns()).toEqual(["s1", "s2", "s3"]);
    expect(await say(A.slug, token)).toBe(200);
    expect(await signIns()).toEqual(["s2", "s3"]);
    await vi.waitFor(() => expect(posted.map((p) => p.body.event)).toEqual(["access_not_recognized"]));
    expect(revoked).toEqual([{ userIds: [v] }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: ["admin@a.test"], subject: "Not recognized: Vera says the connection to CRM was not them" });
    // A second click, when the person has signed in again, ends nothing.
    await owner.$executeRawUnsafe(`INSERT INTO "Session"(id,"tenantId","userId","tokenHash","expiresAt") VALUES($1,$2,$3,$1,now()+interval '1 day')`, `s4-${sfx}`, A.id, v);
    expect(await say(A.slug, token)).toBe(200);
    expect(await signIns()).toEqual(["s2", "s3", "s4"]);
    expect(sent).toHaveLength(1);
    // The network they disowned is no habit of theirs: the next one is told again, once.
    sent.length = 0;
    await log([open(v, files, "172.99.1.9")]);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await log([open(v, files, "172.99.1.9", new Date(Date.now() + 5))]);
    await settle();
    expect(sent).toHaveLength(2);
    const said = await owner.$queryRawUnsafe<{ actorId: string }[]>(`SELECT "actorId" FROM "AdminAuditEvent" WHERE "tenantId" = $1 AND action = 'access.not_recognized'`, A.id);
    expect(said).toEqual([{ actorId: v }]);
    await owner.$executeRawUnsafe(`UPDATE "PlatformSettings" SET "notifyUnusualPerson" = null WHERE "tenantId" = $1`, A.id);
    await fresh(A.id);
  });

  it("leaves out agents, old news and a denied connection", async () => {
    await log([open(bot, crm, "192.0.2.50"), { ...open(v, crm, "192.88.1.1"), decision: "DENY" }]);
    await settle();
    await tell(A.id, [open(v, crm, "192.99.1.1", new Date(Date.now() - 2 * DAY))]);
    expect(sent).toEqual([]);
  });

  it("compares a person with their own workspace's log only", async () => {
    // B's person from a network A's person just used: new for them, and told in B.
    await log([open(other, theirs, "198.51.100.7")]);
    await vi.waitFor(async () => expect(await bells(B.id)).toHaveLength(1));
    await tell(B.id, [open(v, crm, "198.51.100.7")]);
    expect(await bells(B.id)).toHaveLength(1);
  });
});
