// Two approvals on a resource, against a real Postgres with RLS: nobody gets in on
// one person's word, whichever way access is given.
//
// Requires TEST_DATABASE_URL (owner connection, schema pushed, bootstrap.sql
// applied with app_password=rls_test_pw); SKIPPED otherwise.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const OWNER_URL = process.env.TEST_DATABASE_URL;
const sfx = crypto.randomUUID().slice(0, 8);
const t = { id: `ta-${sfx}`, slug: `ta-${sfx}` };
const P = (id: string, role: string) => ({ id: `${id}-${sfx}`, email: `${id}-${sfx}@a.test`, name: id, role });
const ann = P("ann", "ADMIN"), bob = P("bob", "ADMIN"), eve = P("eve", "OPERATOR"), vera = P("vera", "VENDOR"), walt = P("walt", "VENDOR");
const site = `tas-${sfx}`, plain = `tap-${sfx}`;
const H = 3_600_000;
const at = (h: number) => new Date(Date.now() + h * H);

vi.mock("next/headers", () => ({ headers: async () => new Map([["x-forwarded-host", `${t.slug}.example.test`]]) as unknown as Headers }));
let me: typeof ann = ann;
vi.mock("@/lib/current-user", () => ({ getCurrentUser: async () => me }));
const sent: { to: string | string[]; subject: string; text: string }[] = [];
vi.mock("@/lib/email/mailer", () => ({ sendMail: async (m: (typeof sent)[number]) => { sent.push(m); return { sent: true }; }, getAdminEmails: async () => [ann.email, bob.email] }));

describe.skipIf(!OWNER_URL)("two approvals", () => {
  let owner: PrismaClient;
  let routes: Record<"decide" | "grant" | "edit" | "ask" | "withdraw", (r: Request, c?: unknown) => Promise<Response>>;
  let allowed: (user: string, site: string) => Promise<boolean>;
  type Row = { status: string; approvedAt: Date | null; approvedById: string | null; firstApprovedById: string | null; requiresApproval: boolean };
  const row = async (id: string) => (await owner.$queryRawUnsafe<Row[]>(`SELECT * FROM "AccessGrant" WHERE id = $1`, id))[0];
  const call = async (who: typeof ann, r: keyof typeof routes, method: string, body: unknown, id = "") => {
    me = who;
    const res = await routes[r](new Request(`https://${t.slug}.example.test/x`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }), { params: Promise.resolve({ id }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> & { id: string; ids: string[]; error?: string; waiting?: unknown } };
  };
  const approve = (who: typeof ann, id: string) => call(who, "decide", "POST", { decision: "approve" }, id);
  const end = (user: string) => owner.$executeRawUnsafe(`UPDATE "AccessGrant" SET status = 'REVOKED' WHERE "userId" = $1`, user);

  beforeAll(async () => {
    owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: OWNER_URL }) });
    await owner.$executeRawUnsafe(`INSERT INTO "Tenant"(id,slug,name,status) VALUES($1,$2,'Two','ACTIVE')`, t.id, t.slug);
    await owner.$executeRawUnsafe(`INSERT INTO "Connector"(id,"tenantId",name,"tokenHash",status) VALUES($1,$2,'c',$1,'ONLINE')`, `c-${t.id}`, t.id);
    for (const u of [ann, bob, eve, vera, walt]) await owner.$executeRawUnsafe(`INSERT INTO "User"(id,"tenantId",email,name,role,status) VALUES($1,$2,$3,$4,$5::"Role",'ACTIVE')`, u.id, t.id, u.email, u.name, u.role);
    for (const [s, two] of [[site, true], [plain, false]] as const) await owner.$executeRawUnsafe(`INSERT INTO "Site"(id,"tenantId","connectorId",name,"accessMode","twoApprovals") VALUES($1,$2,$3,$4,'TRANSPARENT',$5)`, s, t.id, `c-${t.id}`, two ? "Core DB" : "Wiki", two);
    process.env.MULTI_TENANT = "on";
    const x = new URL(OWNER_URL!); x.username = "app"; x.password = "rls_test_pw";
    process.env.APP_DATABASE_URL = x.toString();
    process.env.ENCRYPTION_KEY = "0".repeat(64);
    process.env.ACCESS_DOMAIN = "example.test";
    delete (globalThis as { prismaBase?: unknown }).prismaBase;
    vi.resetModules();
    const { withTenant } = await import("@/lib/tenant/scope");
    const { evaluateAccess } = await import("./evaluate");
    allowed = (u, s) => withTenant(t.id, async () => (await evaluateAccess(u, s, new Date())).allow);
    const load = async (p: Promise<unknown>, k: string) => ((await p) as Record<string, never>)[k] as (typeof routes)["ask"];
    routes = {
      decide: await load(import("@/app/api/admin/grants/[id]/decision/route"), "POST"),
      grant: await load(import("@/app/api/admin/grants/route"), "POST"),
      edit: await load(import("@/app/api/admin/grants/[id]/route"), "PATCH"),
      ask: await load(import("@/app/api/access/requests/route"), "POST"),
      withdraw: await load(import("@/app/api/access/requests/[id]/route"), "DELETE"),
    };
  });
  afterAll(async () => {
    await owner.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, t.id);
    await owner.$disconnect();
    for (const k of ["MULTI_TENANT", "APP_DATABASE_URL", "ENCRYPTION_KEY", "ACCESS_DOMAIN"]) delete process.env[k];
  });

  it("a request opens after two different people, and tells the others after the first", async () => {
    const { body: { id } } = await call(vera, "ask", "POST", { siteId: site, note: "Index rebuild tonight", endsAt: at(4).toISOString() });
    sent.length = 0;
    expect((await approve(ann, id)).body).toMatchObject({ ok: true, waiting: true });
    expect(await allowed(vera.id, site)).toBe(false);
    await vi.waitFor(() => expect(sent.filter((m) => m.subject.includes("approval")).map((m) => [m.to, m.subject])).toEqual([[[bob.email], "One more approval needed: Core DB"]]));
    expect(await approve(ann, id)).toMatchObject({ status: 409, body: { error: "second_person" } });
    expect(await allowed(vera.id, site)).toBe(false);
    expect((await approve(eve, id)).body).toEqual({ ok: true });
    expect(await allowed(vera.id, site)).toBe(true);
    expect(await row(id)).toMatchObject({ firstApprovedById: ann.id, approvedById: eve.id });
  });

  it("two people approved it: one person cannot make it longer, but can shorten it", async () => {
    const [g] = await owner.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "AccessGrant" WHERE "userId" = $1 AND status = 'ACTIVE'`, vera.id);
    expect(await call(bob, "edit", "PATCH", { endsAt: at(48).toISOString() }, g.id)).toMatchObject({ status: 409, body: { error: "two_approvals" } });
    expect(await call(bob, "edit", "PATCH", { passwordCheckout: true }, g.id)).toMatchObject({ status: 409 });
    expect(await call(bob, "edit", "PATCH", { endsAt: at(2).toISOString() }, g.id)).toMatchObject({ status: 200 });
    await end(vera.id);
  });

  it("access an admin gives waits for somebody else", async () => {
    const r = await call(ann, "grant", "POST", { userId: walt.id, siteIds: [site, plain], endsAt: at(4).toISOString() });
    expect(r).toMatchObject({ status: 201, body: { waiting: 1 } });
    expect(await allowed(walt.id, plain)).toBe(true);
    expect(await allowed(walt.id, site)).toBe(false);
    const id = r.body.ids[0];
    expect(await call(walt, "withdraw", "DELETE", null, id)).toMatchObject({ status: 404 });
    expect(await call(bob, "grant", "POST", { userId: walt.id, siteIds: [site] })).toMatchObject({ status: 409, body: { error: "already_waiting" } });
    expect(await approve(ann, id)).toMatchObject({ status: 409 });
    // Longer while it waits: what the first one approved is gone, the count starts again.
    expect(await call(bob, "edit", "PATCH", { endsAt: at(40).toISOString() }, id)).toMatchObject({ status: 200 });
    expect((await row(id)).firstApprovedById).toBeNull();
    expect((await approve(bob, id)).body).toMatchObject({ waiting: true });
    expect((await approve(ann, id)).body).toEqual({ ok: true });
    expect(await allowed(walt.id, site)).toBe(true);
    await end(walt.id);
  });

  it("nobody approves their own access, asked for or given", async () => {
    const { body: { ids: [id] } } = await call(bob, "grant", "POST", { userId: bob.id, siteIds: [site], endsAt: at(4).toISOString() });
    expect((await row(id)).firstApprovedById).toBeNull();
    expect(await approve(bob, id)).toMatchObject({ status: 409, body: { error: "own_request" } });
    expect((await approve(ann, id)).body).toMatchObject({ waiting: true });
    expect(await approve(bob, id)).toMatchObject({ status: 409 });
    expect(await allowed(bob.id, site)).toBe(false);
    await end(bob.id);
  });

  it("a first approver who may no longer approve does not count", async () => {
    const { body: { id } } = await call(vera, "ask", "POST", { siteId: site, note: "Index rebuild again", endsAt: at(4).toISOString() });
    await approve(eve, id);
    await owner.$executeRawUnsafe(`UPDATE "User" SET role = 'AUDITOR' WHERE id = $1`, eve.id);
    expect((await approve(ann, id)).body).toMatchObject({ waiting: true });
    expect(await allowed(vera.id, site)).toBe(false);
    expect((await approve(bob, id)).body).toEqual({ ok: true });
    await end(vera.id);
  });

  it("two people at the same moment count as two, the same person twice as one", async () => {
    const ask = async () => (await call(vera, "ask", "POST", { siteId: site, note: "At the same moment", endsAt: at(4).toISOString() })).body.id;
    const { withTenant } = await import("@/lib/tenant/scope");
    const { decideGrant } = await import("./grants");
    const one = (id: string, who: string) => withTenant(t.id, () => decideGrant(id, "approve", who));
    const a = await ask();
    expect((await Promise.all([one(a, ann.id), one(a, ann.id)])).sort()).toEqual(["first", "second_person"]);
    expect(await allowed(vera.id, site)).toBe(false);
    await end(vera.id);
    const b = await ask();
    expect((await Promise.all([one(b, ann.id), one(b, bob.id)])).sort()).toEqual(["first", "ok"]);
    await end(vera.id);
  });

  it("one approval stays enough everywhere else", async () => {
    const { body: { id } } = await call(vera, "ask", "POST", { siteId: plain, note: "Reading the wiki page", endsAt: at(4).toISOString() });
    expect((await approve(ann, id)).body).toEqual({ ok: true });
    expect(await allowed(vera.id, plain)).toBe(true);
  });
});
