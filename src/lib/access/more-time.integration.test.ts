// More time on access that is about to end, against a real Postgres with RLS:
// the request starts where the access ends and keeps its hours, is refused when
// it makes no sense, goes when the access it follows is revoked, and people are
// told once that their access ends, where the workspace turned that on.
//
// Requires TEST_DATABASE_URL (owner connection, schema pushed, bootstrap.sql
// applied with app_password=rls_test_pw); SKIPPED otherwise.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const OWNER_URL = process.env.TEST_DATABASE_URL;
const sfx = crypto.randomUUID().slice(0, 8);
const tA = { id: `mt-a-${sfx}`, slug: `mt-a-${sfx}` };
const tB = { id: `mt-b-${sfx}`, slug: `mt-b-${sfx}` };
const u = { admin: `mt-adm-${sfx}`, v: `mt-v-${sfx}`, w: `mt-w-${sfx}`, b: `mt-bv-${sfx}` };
const s1 = `mt-s1-${sfx}`, s2 = `mt-s2-${sfx}`, sB = `mt-sb-${sfx}`;
const H = 3_600_000;
const at = (h: number) => new Date(Date.now() + h * H);
const schedule = { timezone: "Europe/Istanbul", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" };

vi.mock("next/headers", () => ({ headers: async () => new Map([["x-forwarded-host", `${tA.slug}.example.test`]]) as unknown as Headers }));
let me = { id: u.v, email: `${u.v}@a.test`, name: "Vera", role: "VENDOR" };
vi.mock("@/lib/current-user", () => ({ getCurrentUser: async () => me }));
const sent: { to: string | string[]; subject: string; text: string }[] = [];
const posted: { url: string; body: Record<string, unknown> }[] = [];
vi.mock("@/lib/net/guarded-fetch", async (orig) => ({
  ...(await orig<typeof import("@/lib/net/guarded-fetch")>()),
  tenantFetch: async (url: string, init: { body: string }) => { posted.push({ url, body: JSON.parse(init.body) }); return new Response("ok"); },
}));
vi.mock("@/lib/email/mailer", () => ({ sendMail: async (m: (typeof sent)[number]) => { sent.push(m); return { sent: true }; }, getAdminEmails: async () => ["admin@a.test"] }));

describe.skipIf(!OWNER_URL)("more time", () => {
  let owner: PrismaClient;
  let withTenant: <T>(t: string, fn: () => Promise<T>) => Promise<T>;
  let endingMails: typeof import("./ending").endingMails;
  let grants: typeof import("./grants");
  let POST: (r: Request) => Promise<Response>;
  const end = at(20);
  const row = async (id: string) => (await owner.$queryRawUnsafe<{ status: string; startsAt: Date; endsAt: Date; schedule: unknown; extendsId: string | null; checkoutDenied: boolean; revokedById: string | null; id: string }[]>(`SELECT * FROM "AccessGrant" WHERE id = $1`, id))[0];
  const ask = async (b: Record<string, unknown>) => {
    const r = await POST(new Request(`https://${tA.slug}.example.test/api/access/requests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ note: "The migration is not finished", ...b }) }));
    return { status: r.status, body: (await r.json()) as { id: string; error?: string } };
  };
  const grant = (id: string, t: string, user: string, site: string, from: Date, to: Date | null, sched: unknown = null) =>
    owner.$executeRawUnsafe(`INSERT INTO "AccessGrant"(id,"tenantId","userId","siteId",status,"startsAt","endsAt",schedule,"checkoutDenied") VALUES($1,$2,$3,$4,'ACTIVE',$5,$6,$7::jsonb,false)`, id, t, user, site, from, to, sched ? JSON.stringify(sched) : null);

  beforeAll(async () => {
    owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: OWNER_URL }) });
    for (const t of [tA, tB]) {
      await owner.$executeRawUnsafe(`INSERT INTO "Tenant"(id,slug,name,status) VALUES($1,$2,'More','ACTIVE')`, t.id, t.slug);
      await owner.$executeRawUnsafe(`INSERT INTO "Connector"(id,"tenantId",name,"tokenHash",status) VALUES($1,$2,'c',$1,'ONLINE')`, `c-${t.id}`, t.id);
    }
    for (const [id, role, t] of [[u.admin, "ADMIN", tA.id], [u.v, "VENDOR", tA.id], [u.w, "VENDOR", tA.id], [u.b, "VENDOR", tB.id]]) await owner.$executeRawUnsafe(`INSERT INTO "User"(id,"tenantId",email,name,role,status) VALUES($1,$2,$3,$1,$4,'ACTIVE')`, id, t, `${id}@a.test`, role);
    for (const [s, n, t] of [[s1, "CRM", tA.id], [s2, "Files", tA.id], [sB, "Other", tB.id]]) await owner.$executeRawUnsafe(`INSERT INTO "Site"(id,"tenantId","connectorId",name,"accessMode") VALUES($1,$2,$3,$4,'TRANSPARENT')`, s, t, `c-${t}`, n);
    await grant("g1" + sfx, tA.id, u.v, s1, at(-240), end, schedule);
    await grant("g2" + sfx, tA.id, u.v, s2, at(-240), at(22));
    await grant("g3" + sfx, tA.id, u.w, s1, at(-240), at(24 * 30));
    await grant("g4" + sfx, tB.id, u.b, sB, at(-240), at(20));
    process.env.MULTI_TENANT = "on";
    const x = new URL(OWNER_URL!); x.username = "app"; x.password = "rls_test_pw";
    process.env.APP_DATABASE_URL = x.toString();
    process.env.ENCRYPTION_KEY = "0".repeat(64);
    process.env.ACCESS_DOMAIN = "example.test";
    delete (globalThis as { prismaBase?: unknown }).prismaBase;
    vi.resetModules();
    ({ withTenant } = await import("@/lib/tenant/scope"));
    ({ endingMails } = await import("./ending"));
    grants = await import("./grants");
    ({ POST } = (await import("@/app/api/access/requests/route")) as unknown as { POST: typeof POST });
  });
  afterAll(async () => {
    for (const t of [tA, tB]) await owner.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, t.id);
    await owner.$disconnect();
    for (const k of ["MULTI_TENANT", "APP_DATABASE_URL", "ENCRYPTION_KEY", "ACCESS_DOMAIN"]) delete process.env[k];
  });

  it("tells nobody until the workspace turns it on, then each person once", async () => {
    expect(await withTenant(tA.id, () => endingMails())).toEqual([]);
    await withTenant(tA.id, async () => {
      const p = await import("@/lib/settings/platform");
      await p.savePlatformSettings({ ...(await p.getPlatformSettings()), notifyAccessEnding: true });
    });
    const m = await withTenant(tA.id, () => endingMails());
    expect(m.map((x) => x.to)).toEqual([`${u.v}@a.test`]);
    expect(m[0].subject).toBe("Your access to 2 resources ends soon");
    expect(m[0].text).toContain("CRM: ends");
    expect(m[0].text).toContain("Files: ends");
    expect(await withTenant(tA.id, () => endingMails())).toEqual([]);
    await owner.$executeRawUnsafe(`UPDATE "AccessGrant" SET "endsAt" = $2 WHERE id = $1`, "g2" + sfx, at(23)); // moved: told again
    expect((await withTenant(tA.id, () => endingMails())).map((x) => x.subject)).toEqual(["Your access to Files ends soon"]);
  });

  it("starts where the access ends, with its hours and without the password", async () => {
    expect((await ask({ siteId: s1, endsAt: at(200).toISOString() })).body.error).toBe("already_have_access");
    expect((await ask({ siteId: s1, extend: "g1" + sfx, endsAt: at(10).toISOString() })).body.error).toBe("invalid_date");
    expect((await ask({ siteId: s1, extend: "g1" + sfx })).body.error).toBe("invalid_date");
    expect((await ask({ siteId: s2, extend: "g1" + sfx, endsAt: at(200).toISOString() })).body.error).toBe("cannot_extend");
    const r = await ask({ siteId: s1, extend: "g1" + sfx, startsAt: at(-1).toISOString(), schedule: null, endsAt: at(200).toISOString() });
    expect(r.status).toBe(201);
    const g = await row(r.body.id);
    expect(g.startsAt.getTime()).toBe(end.getTime());
    expect(g).toMatchObject({ extendsId: "g1" + sfx, schedule, checkoutDenied: true, status: "ACTIVE" });
    const mail = await vi.waitFor(() => { const m = sent.find((x) => x.subject === "More time asked for: CRM"); if (!m) throw new Error(`sent: ${JSON.stringify(sent)}`); return m; });
    expect(mail.text).toContain("asks for more time on CRM");
    expect((await ask({ siteId: s1, extend: "g1" + sfx, endsAt: at(300).toISOString() })).body.error).toBe("cannot_extend"); // one at a time
  });

  it("is refused for somebody else's access and for access with weeks left", async () => {
    me = { id: u.w, email: `${u.w}@a.test`, name: "Wim", role: "VENDOR" };
    expect((await ask({ siteId: s1, extend: "g1" + sfx, endsAt: at(200).toISOString() })).body.error).toBe("cannot_extend");
    expect((await ask({ siteId: s1, extend: "g3" + sfx, endsAt: at(24 * 40).toISOString() })).body.error).toBe("cannot_extend");
    me = { id: u.v, email: `${u.v}@a.test`, name: "Vera", role: "VENDOR" };
  });

  it("goes when the access it follows is revoked", async () => {
    const later = (await owner.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "AccessGrant" WHERE "extendsId" = $1`, "g1" + sfx))[0].id;
    await withTenant(tA.id, () => grants.decideGrant(later, "approve", u.admin));
    await withTenant(tA.id, () => grants.revokeGrant("g1" + sfx, { userId: u.admin }));
    expect(await row(later)).toMatchObject({ status: "REVOKED", revokedById: u.admin });
    const log = await owner.$queryRawUnsafe<{ summary: string }[]>(`SELECT summary FROM "AdminAuditEvent" WHERE "targetId" = $1`, later);
    expect(log.map((l) => l.summary)).toEqual([`Revoked the extra time of ${u.v}@a.test on CRM, with the access it follows`]);
  });

  it("stays when the access it followed had already ended", async () => {
    await owner.$executeRawUnsafe(`UPDATE "AccessGrant" SET "endsAt" = now() - interval '1 hour' WHERE id = $1`, "g2" + sfx);
    await grant("g5" + sfx, tA.id, u.v, s2, at(-1), at(100));
    await owner.$executeRawUnsafe(`UPDATE "AccessGrant" SET "extendsId" = $2 WHERE id = $1`, "g5" + sfx, "g2" + sfx);
    await withTenant(tA.id, () => grants.revokeGrant("g2" + sfx, { userId: u.admin }));
    expect((await row("g5" + sfx)).status).toBe("ACTIVE");
  });

  // A live grant of Vera's on `site` and approved extra time after it.
  const pair = async (n: string, hours = 20) => {
    const [a, b, c] = [`${n}a${sfx}`, `${n}b${sfx}`, `${n}c${sfx}`];
    await owner.$executeRawUnsafe(`DELETE FROM "AccessGrant" WHERE "userId" = $1`, u.v);
    await grant(a, tA.id, u.v, s1, at(-240), at(hours));
    await grant(b, tA.id, u.v, s1, at(hours), at(hours + 100));
    await grant(c, tA.id, u.v, s1, at(hours + 100), at(hours + 200));
    await owner.$executeRawUnsafe(`UPDATE "AccessGrant" SET "extendsId" = CASE id WHEN $1 THEN $3 ELSE $1 END WHERE id IN ($1, $2)`, b, c, a);
    return [a, b, c];
  };
  const statuses = async (ids: string[]) => Promise.all(ids.map(async (i) => (await row(i)).status));

  it("goes, with what follows it, when the access is moved to an earlier end, and stays when it is moved later", async () => {
    const ids = await pair("m");
    const end0 = (await row(ids[0])).endsAt;
    await withTenant(tA.id, () => grants.endMovedEarlier(ids[0], end0, at(30), { userId: u.admin }));
    expect(await statuses(ids)).toEqual(["ACTIVE", "ACTIVE", "ACTIVE"]);
    await withTenant(tA.id, () => grants.endMovedEarlier(ids[0], end0, at(2), { userId: u.admin }));
    expect(await statuses(ids)).toEqual(["ACTIVE", "REVOKED", "REVOKED"]);
  });

  it("goes when a review said revoke and the access ran out before the review closed", async () => {
    const { closeReview } = await import("@/lib/review/store");
    const ids = await pair("r", -1);
    for (const [rid, decision, want] of [["keep", "keep", "ACTIVE"], ["rev", "revoke", "REVOKED"]]) {
      const r = `${rid}-${sfx}`;
      await owner.$executeRawUnsafe(`INSERT INTO "AccessReview"(id,"tenantId",name,status,"opensAt","dueDays","onNoAnswer") VALUES($1,$2,'Q','open',now(),7,'keep')`, r, tA.id);
      await owner.$executeRawUnsafe(`INSERT INTO "AccessReviewItem"(id,"tenantId","reviewId","grantId","userId","siteId","userLabel","userEmail","userRole","siteName","grantCreatedAt",decision,"decidedById") VALUES($1,$2,$1,$3,$4,$5,'Vera','v','VENDOR','CRM',now(),$6,$7)`, r, tA.id, ids[0], u.v, s1, decision, u.admin);
      await withTenant(tA.id, () => closeReview(r, null));
      expect(await statuses(ids.slice(1))).toEqual([want, want]);
      const item = await owner.$queryRawUnsafe<{ outcome: string }[]>(`SELECT outcome FROM "AccessReviewItem" WHERE id = $1`, r);
      expect(item[0].outcome).toBe(decision === "revoke" ? "revoked" : "gone");
    }
  });

  it("is not written after a revoke that came while the ticket was looked up, nor twice at once", async () => {
    const [a] = await pair("q");
    await owner.$executeRawUnsafe(`DELETE FROM "AccessGrant" WHERE "extendsId" IS NOT NULL AND "userId" = $1`, u.v);
    const endsAt = (await row(a)).endsAt;
    const make = (over: object = {}) => withTenant(tA.id, () => grants.createAccessRequest({ userId: u.v, siteId: s1, startsAt: endsAt, endsAt: at(90), note: "n", schedule: null, approvedByTicket: true, extend: { id: a, endsAt }, ...over }));
    expect(await make({ extend: { id: a, endsAt: at(5) } })).toEqual({ ok: false, reason: "cannot_extend" });
    const both = await Promise.all([make(), make(), make()]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    await owner.$executeRawUnsafe(`DELETE FROM "AccessGrant" WHERE "extendsId" = $1`, a);
    // The revoke holds the row; the request waits for it and then finds the access gone.
    const [, late] = await Promise.all([
      withTenant(tA.id, async () => { await grants.revokeGrant(a, { userId: u.admin }); await new Promise((r) => setTimeout(r, 300)); }),
      new Promise((r) => setTimeout(r, 100)).then(() => make()),
    ]);
    expect(late).toEqual({ ok: false, reason: "cannot_extend" });
  });

  it("tells again after a mail that did not go out", async () => {
    const { endingNotTold } = await import("./ending");
    await owner.$executeRawUnsafe(`DELETE FROM "AccessGrant" WHERE "userId" = $1`, u.v);
    await grant("t" + sfx, tA.id, u.v, s1, at(-240), at(10));
    const [m] = await withTenant(tA.id, () => endingMails());
    expect(await withTenant(tA.id, () => endingMails())).toEqual([]);
    await withTenant(tA.id, () => endingNotTold(m));
    expect((await withTenant(tA.id, () => endingMails())).map((x) => x.to)).toEqual([`${u.v}@a.test`]);
  });

  it("extra time follows a change of the hours, unless it has hours of its own", async () => {
    const narrow = { timezone: "Europe/Istanbul", days: [1, 2], start: "10:00", end: "12:00" }, own = { ...narrow, days: [3] };
    await grant("h1" + sfx, tA.id, u.w, s2, at(-240), at(20), schedule);
    for (const [id, after, sched] of [["h2", "h1", schedule], ["h3", "h2", schedule], ["h4", "h1", own]] as const) {
      await grant(id + sfx, tA.id, u.w, s2, at(20), at(90), sched);
      await owner.$executeRawUnsafe(`UPDATE "AccessGrant" SET "extendsId" = $2 WHERE id = $1`, id + sfx, after + sfx);
    }
    expect(await withTenant(tA.id, () => grants.hoursChanged("h1" + sfx, schedule, narrow, { userId: u.admin }))).toBe(2);
    expect([(await row("h2" + sfx)).schedule, (await row("h3" + sfx)).schedule, (await row("h4" + sfx)).schedule]).toEqual([narrow, narrow, own]);
    expect(await withTenant(tA.id, () => grants.hoursChanged("h1" + sfx, narrow, null))).toBe(2);
    expect((await row("h2" + sfx)).schedule).toBeNull();
    expect(await withTenant(tA.id, () => grants.hoursChanged("h1" + sfx, null, null))).toBe(0);
  });

  it("posts a request to the webhook only where the workspace turned that on, and after it is saved", async () => {
    const p = await withTenant(tA.id, async () => import("@/lib/settings/platform"));
    const { postWebhook } = await import("@/lib/notifications/webhook");
    const { requestEvent } = await import("@/lib/notifications/webhook-body");
    const e = requestEvent({ person: "Vera", email: "v@a.test", site: "CRM", consoleUrl: "https://w" });
    const set = (x: object) => withTenant(tA.id, async () => p.savePlatformSettings({ ...(await p.getPlatformSettings()), ...x }));
    await set({ notificationWebhookUrl: "https://hooks.example.test/x", notificationWebhookFormat: "teams" });
    posted.length = 0;
    await withTenant(tA.id, () => postWebhook(e));
    expect(posted).toEqual([]);
    await set({ webhookAccessRequests: true });
    await withTenant(tA.id, async () => { await postWebhook(e); expect(posted).toEqual([]); });
    await vi.waitFor(() => expect(posted).toHaveLength(1)); // nobody waits for it
    expect(posted[0].body.type).toBe("message");
    await withTenant(tB.id, () => postWebhook(e)); // another workspace has no webhook
    await new Promise((r) => setTimeout(r, 50));
    expect(posted).toHaveLength(1);
  });
});
