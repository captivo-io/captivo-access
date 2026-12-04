// The platform console's SQL functions against a real database (schema pushed,
// bootstrap.sql applied); SKIPPED without TEST_DATABASE_URL.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const HAS_DB = !!process.env.TEST_DATABASE_URL;
const d = describe.skipIf(!HAS_DB);
let db: PrismaClient;
const T = `t-int-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
  if (!HAS_DB) return;
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.TEST_DATABASE_URL }) });
  await db.$queryRawUnsafe(`SELECT platform_create_tenant($1, $1, 'Integration', NULL)`, T);
  await db.$executeRawUnsafe(`INSERT INTO "AdminAuditEvent"(id,"tenantId","timestamp","actorEmail",action,summary) VALUES
    ($1||'-a',$1,now() at time zone 'utc','x@example.com','auth.sign_in','x signed in'),
    ($1||'-b',$1,(now() at time zone 'utc') - interval '3 hours','x@example.com','auth.sign_in','x signed in'),
    ($1||'-c',$1,now() at time zone 'utc','y@example.com','grant.create','Raised the cap to 50% for y'),
    ($1||'-d',$1,now() at time zone 'utc','z@example.com','grant.create','Raised the cap to 50 for z')`, T);
});
afterAll(async () => {
  if (!HAS_DB) return;
  await db.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id=$1`, T);
  await db.$disconnect();
});

d("platform console SQL", () => {
  it("platform_sign_ins_hourly gives 24 hours, oldest first, counting sign-ins", async () => {
    const rows = await db.$queryRawUnsafe<{ hour: Date; signIns: bigint }[]>(`SELECT * FROM platform_sign_ins_hourly()`);
    expect(rows).toHaveLength(24);
    expect(new Date(rows[0].hour).getTime()).toBeLessThan(new Date(rows[23].hour).getTime());
    expect(rows.reduce((a, r) => a + Number(r.signIns), 0)).toBeGreaterThanOrEqual(2);
  });

  it("platform_admin_events matches the search literally and clamps the limit", async () => {
    const pct = await db.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM platform_admin_events(100, $1, '50%')`, T);
    expect(pct.map((r) => r.id)).toEqual([`${T}-c`]);
    const all = await db.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM platform_admin_events(100, $1, '%')`, T);
    expect(all.map((r) => r.id)).toEqual([`${T}-c`]);
    const one = await db.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM platform_admin_events(-5, $1, NULL)`, T);
    expect(one).toHaveLength(1);
  });
});
