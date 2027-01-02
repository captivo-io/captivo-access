// Keeping a resource at the top of My access, on a real Postgres as the app
// role: the array statements, who may name which resource, and that a request
// in one workspace cannot reach a person in another.
//
// Requires TEST_DATABASE_URL (schema pushed, bootstrap.sql applied, `app` role
// present); SKIPPED otherwise. MUST run in its own vitest process.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const OWNER_URL = process.env.TEST_DATABASE_URL;
const s = crypto.randomUUID().slice(0, 8);
const A = { id: `fav-a-${s}`, slug: `fav-a-${s}` }, B = { id: `fav-b-${s}`, slug: `fav-b-${s}` };
const USER = `fav-u-${s}`;
let mockHost = "";
vi.mock("next/headers", () => ({ headers: async () => new Map([["x-forwarded-host", mockHost]]) as unknown as Headers }));
vi.mock("@/lib/current-user", () => ({ getCurrentUser: async () => ({ id: USER }) }));

describe.skipIf(!OWNER_URL)("/api/portal/favorite", () => {
  let owner: PrismaClient;
  let POST: (req: Request) => Promise<Response>;
  const favs = async () => (await owner.user.findUniqueOrThrow({ where: { id: USER }, select: { favoriteSites: true } })).favoriteSites;
  const send = async (body: unknown) => (await POST(new Request("http://t/api/portal/favorite", { method: "POST", body: JSON.stringify(body) }))).status;

  beforeAll(async () => {
    owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: OWNER_URL }) });
    for (const t of [A, B]) await owner.tenant.create({ data: { id: t.id, slug: t.slug, name: t.slug, status: "ACTIVE" } });
    await owner.user.create({ data: { id: USER, tenantId: A.id, email: `${s}@a.test`, name: "Ayşe", role: "VENDOR" } });
    await owner.connector.create({ data: { id: `fav-c-${s}`, tenantId: A.id, name: "c", tokenHash: s, status: "PENDING" } });
    for (const n of ["1", "2", "3"]) await owner.site.create({ data: { id: `fav-s${n}-${s}`, tenantId: A.id, connectorId: `fav-c-${s}`, name: n, accessMode: "GATEWAY" } });
    for (const n of ["1", "2"]) await owner.accessGrant.create({ data: { tenantId: A.id, userId: USER, siteId: `fav-s${n}-${s}`, status: "ACTIVE" } });
    const app = new URL(OWNER_URL!);
    app.username = "app";
    app.password = "rls_test_pw";
    process.env.MULTI_TENANT = "on";
    process.env.APP_DATABASE_URL = app.toString();
    process.env.ACCESS_DOMAIN = "example.test";
    process.env.ENCRYPTION_KEY = "0".repeat(64);
    delete (globalThis as { prismaBase?: unknown }).prismaBase;
    vi.resetModules();
    ({ POST } = await import("./route"));
    mockHost = `${A.slug}.example.test`;
  });
  afterAll(async () => {
    await owner.tenant.deleteMany({ where: { id: { in: [A.id, B.id] } } });
    await owner.$disconnect();
    for (const k of ["MULTI_TENANT", "APP_DATABASE_URL", "ACCESS_DOMAIN", "ENCRYPTION_KEY"]) delete process.env[k];
  });

  it("adds once, removes, and two clicks at the same moment both count", async () => {
    expect(await Promise.all([send({ siteId: `fav-s1-${s}`, on: true }), send({ siteId: `fav-s2-${s}`, on: true })])).toEqual([200, 200]);
    expect((await favs()).sort()).toEqual([`fav-s1-${s}`, `fav-s2-${s}`]);
    expect(await send({ siteId: `fav-s1-${s}`, on: true })).toBe(200);
    expect(await favs()).toHaveLength(2);
    expect(await send({ siteId: `fav-s1-${s}`, on: false })).toBe(200);
    expect(await favs()).toEqual([`fav-s2-${s}`]);
  });

  it("refuses a resource the person never had, and a malformed request", async () => {
    expect(await send({ siteId: `fav-s3-${s}`, on: true })).toBe(404);
    for (const bad of [{}, { siteId: 1, on: true }, { siteId: "x" }, { siteId: "x".repeat(65), on: true }, null]) expect(await send(bad)).toBe(400);
    expect(await favs()).toEqual([`fav-s2-${s}`]);
  });

  it("stops at the limit", async () => {
    await owner.user.update({ where: { id: USER }, data: { favoriteSites: Array.from({ length: 100 }, (_, i) => `x${i}`) } });
    expect(await send({ siteId: `fav-s1-${s}`, on: true })).toBe(409);
    expect(await favs()).toHaveLength(100);
    await owner.user.update({ where: { id: USER }, data: { favoriteSites: [`fav-s2-${s}`] } });
  });

  it("through another workspace's address nothing changes", async () => {
    mockHost = `${B.slug}.example.test`;
    expect(await send({ siteId: `fav-s1-${s}`, on: true })).toBe(404);
    await send({ siteId: `fav-s2-${s}`, on: false });
    expect(await favs()).toEqual([`fav-s2-${s}`]);
    mockHost = `${A.slug}.example.test`;
  });
});
