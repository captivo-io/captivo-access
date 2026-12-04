// Multi-directory against a real Postgres with RLS:
//   - the legacy single-directory table (DirectoryConfig, gone from the schema)
//     is parked before db push (prisma/rls/directory-config-park.sql) and
//     prisma/rls/directories.sql copies a tenant that has no directory (domain,
//     NetBIOS name, the old connector as the only binding, the reset account
//     pruned to that connector's key, mappings and directory-managed users
//     back-filled), leaves a tenant that has directories alone, never binds
//     another tenant's connector, and drops the legacy table; a second run, or
//     a legacy table brought back by a rollback, changes no directory;
//   - Directory and DirectoryConnector are tenant-isolated for the app role;
//   - a directory cannot be bound to another tenant's connector;
//   - deleting the last directory is final: a later migrate does not bring it back.
//
// Requires TEST_DATABASE_URL (owner connection, schema pushed, bootstrap.sql
// applied with app_password=rls_test_pw); SKIPPED otherwise. Run it in its own
// vitest process (it mutates process env and the db module cache).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const OWNER_URL = process.env.TEST_DATABASE_URL;
const suffix = crypto.randomUUID().slice(0, 8);
const tA = `dir-a-${suffix}`;
const tB = `dir-b-${suffix}`;
const tC = `dir-c-${suffix}`;
const [home, lab, cw, other] = ["home", "lab", "cw", "other"].map((n) => `${n}-${suffix}`);
const keys = { home: `KEY_HOME_${suffix}`, lab: `KEY_LAB_${suffix}`, cw: `KEY_CW_${suffix}` };
const PARK = readFileSync("prisma/rls/directory-config-park.sql", "utf8");
const MIGRATION = readFileSync("prisma/rls/directories.sql", "utf8");
// The legacy table exactly as `db push` made it up to 2.96.0 (from a pg_dump).
const LEGACY_TABLE = [
  `CREATE TABLE public."DirectoryConfig" (
    "tenantId" text DEFAULT 'default' NOT NULL PRIMARY KEY REFERENCES "Tenant"(id) ON UPDATE CASCADE ON DELETE CASCADE,
    enabled boolean DEFAULT false NOT NULL,
    "connectorId" text REFERENCES "Connector"(id) ON UPDATE CASCADE ON DELETE SET NULL,
    host text DEFAULT '' NOT NULL, port integer DEFAULT 389 NOT NULL, security text DEFAULT 'STARTTLS' NOT NULL,
    "insecureSkipVerify" boolean DEFAULT false NOT NULL, "caCertPem" text DEFAULT '' NOT NULL,
    "baseDN" text DEFAULT '' NOT NULL, "bindDN" text DEFAULT '' NOT NULL, "bindPassword" text DEFAULT '' NOT NULL,
    "lastTestedAt" timestamp(3), "lastTestOk" boolean, "lastTestDetail" text,
    "createdAt" timestamp(3) DEFAULT CURRENT_TIMESTAMP NOT NULL, "updatedAt" timestamp(3) NOT NULL,
    "resetSeals" jsonb, "resetUsername" text DEFAULT '' NOT NULL)`,
  `CREATE INDEX "DirectoryConfig_connectorId_idx" ON public."DirectoryConfig" ("connectorId")`,
  `ALTER TABLE public."DirectoryConfig" ENABLE ROW LEVEL SECURITY`,
];
const SEAL = (n: number) => "cv1:" + Buffer.alloc(60, n).toString("base64");

function toAppUrl(owner: string): string {
  const u = new URL(owner);
  u.username = "app";
  u.password = "rls_test_pw";
  return u.toString();
}

describe.skipIf(!OWNER_URL)("directories", () => {
  let owner: PrismaClient;
  let withTenant: <T>(t: string, fn: () => Promise<T>) => Promise<T>;
  let config: typeof import("@/lib/directory/config");
  let db: typeof import("@/lib/db").db;
  const legacyTables = () =>
    owner
      .$queryRawUnsafe<{ t: string }[]>(`SELECT table_schema || '.' || table_name AS t FROM information_schema.tables WHERE table_name = 'DirectoryConfig' ORDER BY 1`)
      .then((r) => r.map((x) => x.t));
  const dirId = () => owner.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "Directory" WHERE "tenantId" = $1`, tA).then((r) => r[0]?.id);

  beforeAll(async () => {
    owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: OWNER_URL }) });
    await owner.$executeRawUnsafe(`INSERT INTO "Tenant"(id,slug,name,status) VALUES($1,$1,'Dir A','ACTIVE'),($2,$2,'Dir B','ACTIVE'),($3,$3,'Dir C','ACTIVE')`, tA, tB, tC);
    await owner.$executeRawUnsafe(
      `INSERT INTO "Connector"(id,"tenantId",name,"tokenHash",status,"vaultPublicKey") VALUES
        ($1,$5,'Home Connector',$1,'ONLINE',$6),($2,$5,'LAB Connector',$2,'OFFLINE',$7),($3,$5,'CW Connector',$3,'ONLINE',$8),($4,$9,'Other',$4,'ONLINE',NULL)`,
      home, lab, cw, other, tA, keys.home, keys.lab, keys.cw, tB,
    );
    await owner.$executeRawUnsafe(`UPDATE "Connector" SET version = '2.91.8' WHERE "tenantId" IN ($1, $2)`, tA, tB);
    for (const sql of LEGACY_TABLE) await owner.$executeRawUnsafe(sql);
    await owner.$executeRawUnsafe(
      `INSERT INTO "DirectoryConfig"("tenantId",enabled,"connectorId",host,port,security,"caCertPem","baseDN","bindDN","bindPassword","resetUsername","resetSeals","updatedAt")
       VALUES($1,true,$2,'dc.acme.local',636,'LDAPS','','dc=acme,dc=local','captivo.reconcile@acme.local','x','ACME\\captivo.reconcile',$3::jsonb,now())`,
      tA, home, JSON.stringify({ [keys.home]: "cv1:aaa", [keys.lab]: "cv1:bbb", [keys.cw]: "cv1:ccc" }),
    );
    // Tenant B's row names tenant A's connector (the old foreign key did not check the tenant).
    await owner.$executeRawUnsafe(
      `INSERT INTO "DirectoryConfig"("tenantId",enabled,"connectorId",host,"baseDN","bindDN","updatedAt") VALUES($1,true,$2,'dc.beta.local','DC=beta,DC=local','CN=svc,DC=beta,DC=local',now())`,
      tB, home,
    );
    // Tenant C already moved to the new page: its directory wins, its legacy row is not read.
    await owner.$executeRawUnsafe(`INSERT INTO "Directory"(id,"tenantId",name,domain,host,"updatedAt") VALUES($1,$2,'gamma.local','gamma.local','dc2.gamma.local',now())`, `dirc-${suffix}`, tC);
    await owner.$executeRawUnsafe(`INSERT INTO "DirectoryConfig"("tenantId",enabled,host,"baseDN","updatedAt") VALUES($1,true,'old.gamma.local','DC=gamma,DC=local',now())`, tC);
    await owner.$executeRawUnsafe(`INSERT INTO "GroupMapping"(id,"tenantId","groupDN",kind,role,enabled,"updatedAt") VALUES($1,$2,'CN=Administrators,CN=Builtin,DC=acme,DC=local','ROLE','ADMIN',true,now())`, `gm-${suffix}`, tA);
    await owner.$executeRawUnsafe(
      `INSERT INTO "User"(id,"tenantId",email,name,role,status,"directoryManaged") VALUES
        ($1,$3,'jdoe@acme.local','J','OPERATOR','ACTIVE',true),($2,$3,'platform-support@captivo.local','S','ADMIN','ACTIVE',true)`,
      `u-${suffix}`, `sup-${suffix}`, tA,
    );
    process.env.MULTI_TENANT = "on";
    process.env.APP_DATABASE_URL = toAppUrl(OWNER_URL!);
    process.env.ENCRYPTION_KEY = "0".repeat(64);
    delete (globalThis as { prismaBase?: unknown }).prismaBase;
    vi.resetModules();
    ({ withTenant } = await import("@/lib/tenant/scope"));
    config = await import("@/lib/directory/config");
    ({ db } = await import("@/lib/db"));
  });

  afterAll(async () => {
    await owner.$executeRawUnsafe(`DROP TABLE IF EXISTS public."DirectoryConfig"`);
    await owner.$executeRawUnsafe(`DROP SCHEMA IF EXISTS captivo_legacy CASCADE`);
    for (const t of [tA, tB, tC]) await owner.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, t);
    await owner.$disconnect();
    for (const k of ["MULTI_TENANT", "APP_DATABASE_URL", "ENCRYPTION_KEY"]) delete process.env[k];
  });

  it("copies the old directory once, bound to its connector, with the reset account pruned to it", async () => {
    await owner.$executeRawUnsafe(PARK);
    // Parked outside public, where db push does not look.
    expect(await legacyTables()).toEqual(["captivo_legacy.DirectoryConfig"]);
    await owner.$executeRawUnsafe(MIGRATION);
    const [d] = await owner.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT * FROM "Directory" WHERE "tenantId" = $1`, tA);
    expect(d).toMatchObject({ name: "acme.local", domain: "acme.local", netbiosName: "ACME", enabled: true, host: "dc.acme.local", port: 636, security: "LDAPS", userAttribute: "mail", resetUsername: "ACME\\captivo.reconcile" });
    expect(d.resetSeals).toEqual({ [keys.home]: "cv1:aaa" });
    const bound = await owner.$queryRawUnsafe<{ connectorId: string }[]>(`SELECT "connectorId" FROM "DirectoryConnector" WHERE "directoryId" = $1`, d.id);
    expect(bound.map((b) => b.connectorId)).toEqual([home]);
    const [m] = await owner.$queryRawUnsafe<{ directoryId: string }[]>(`SELECT "directoryId" FROM "GroupMapping" WHERE id = $1`, `gm-${suffix}`);
    expect(m.directoryId).toBe(d.id);
    const users = await owner.$queryRawUnsafe<{ email: string; directoryId: string | null }[]>(`SELECT email, "directoryId" FROM "User" WHERE "tenantId" = $1 ORDER BY email`, tA);
    expect(users).toEqual([{ email: "jdoe@acme.local", directoryId: d.id }, { email: "platform-support@captivo.local", directoryId: null }]);
    // The legacy table and its holding schema are gone.
    expect(await legacyTables()).toEqual([]);
    const [schema] = await owner.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'captivo_legacy'`);
    expect(schema.n).toBe(0);
  });

  it("never binds another tenant's connector, and leaves a tenant's existing directories alone", async () => {
    const [b] = await owner.$queryRawUnsafe<{ id: string; domain: string }[]>(`SELECT id, domain FROM "Directory" WHERE "tenantId" = $1`, tB);
    expect(b.domain).toBe("beta.local");
    const bound = await owner.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "DirectoryConnector" WHERE "directoryId" = $1`, b.id);
    expect(bound).toEqual([]);
    const c = await owner.$queryRawUnsafe<{ id: string; host: string }[]>(`SELECT id, host FROM "Directory" WHERE "tenantId" = $1`, tC);
    expect(c).toEqual([{ id: `dirc-${suffix}`, host: "dc2.gamma.local" }]);
  });

  it("changes nothing when run again, nor when a rollback's db push brings the legacy table back", async () => {
    const snapshot = () => owner.$queryRawUnsafe<unknown[]>(`SELECT d.*, (SELECT count(*) FROM "DirectoryConnector" b WHERE b."directoryId" = d.id)::int AS n FROM "Directory" d WHERE "tenantId" IN ($1, $2, $3) ORDER BY id`, tA, tB, tC);
    const before = await snapshot();
    await owner.$executeRawUnsafe(PARK);
    await owner.$executeRawUnsafe(MIGRATION);
    expect(await snapshot()).toEqual(before);
    // An older release's db push makes the table again; its rows never replace a directory.
    for (const sql of LEGACY_TABLE) await owner.$executeRawUnsafe(sql);
    await owner.$executeRawUnsafe(`INSERT INTO "DirectoryConfig"("tenantId",enabled,host,"updatedAt") VALUES($1,true,'stale.acme.local',now())`, tA);
    await owner.$executeRawUnsafe(PARK);
    await owner.$executeRawUnsafe(MIGRATION);
    expect(await snapshot()).toEqual(before);
    expect(await legacyTables()).toEqual([]);
  });

  it("keeps each tenant's directories and bindings to itself", async () => {
    const id = await dirId();
    expect(await withTenant(tB, () => db.directory.findMany({ where: { id } }))).toEqual([]);
    expect(await withTenant(tB, () => db.directoryConnector.findMany({ where: { directoryId: id } }))).toEqual([]);
    expect(await withTenant(tA, () => db.directoryConnector.count({ where: { directoryId: id } }))).toBe(1);
    // Writing into another tenant's rows is refused by the policy's WITH CHECK.
    await expect(withTenant(tB, () => db.directoryConnector.create({ data: { tenantId: tA, directoryId: id, connectorId: other } }))).rejects.toThrow();
  });

  it("never binds another tenant's connector, and prunes the reset account when a connector leaves", async () => {
    const id = (await dirId())!;
    const input = { name: "acme.local", enabled: true, domain: "acme.local", netbiosName: "ACME", upnSuffixes: [], emailDomains: [], userAttribute: "mail" as const, priority: 100, host: "dc.acme.local", port: 636, security: "LDAPS" as const, insecureSkipVerify: false, caCertPem: "", baseDN: "dc=acme,dc=local", bindDN: "captivo.reconcile@acme.local" };
    expect(await withTenant(tA, () => config.saveDirectory(id, { ...input, connectorIds: [home, other] }))).toEqual({ ok: false, error: "connector_not_found" });
    // Home + LAB: the reset account stays with Home (LAB receives a copy from the reshare).
    expect(await withTenant(tA, () => config.saveDirectory(id, { ...input, connectorIds: [home, lab] }))).toEqual({ ok: true, id });
    // LAB only: Home's copy goes, and with it the reset account (no bound key holds one).
    expect(await withTenant(tA, () => config.saveDirectory(id, { ...input, connectorIds: [lab] }))).toEqual({ ok: true, id });
    const d = await withTenant(tA, () => config.getDirectory(id));
    expect(d).toMatchObject({ resetUsername: "", resetKeys: [] });
    expect(d?.connectors.map((c) => c.id)).toEqual([lab]);
  });

  it("copies the reset account only within the binding, and drops a copy held outside it", async () => {
    const reshare = await import("@/lib/vault/reconcile-reshare");
    const id = (await dirId())!;
    await owner.$executeRawUnsafe(`DELETE FROM "DirectoryConnector" WHERE "directoryId" = $1`, id);
    await owner.$executeRawUnsafe(`INSERT INTO "DirectoryConnector"("tenantId","directoryId","connectorId",priority) VALUES($1,$2,$3,0),($1,$2,$4,1)`, tA, id, home, lab);
    // A stray copy for CW (another network), as the old console made.
    await owner.$executeRawUnsafe(`UPDATE "Directory" SET "resetUsername" = 'ACME\\r', "resetSeals" = $2::jsonb WHERE id = $1`, id, JSON.stringify({ [keys.home]: SEAL(1), [keys.cw]: SEAL(3) }));
    const plan = await withTenant(tA, () => reshare.planReconcileCopies());
    const mine = plan.filter((p) => p.owner.kind === "directory" && p.owner.directoryId === id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ source: { id: home }, to: { [keys.lab]: { id: lab } } });
    expect(Object.keys(mine[0].to)).not.toContain(keys.cw);
    const [d] = await owner.$queryRawUnsafe<{ resetSeals: unknown }[]>(`SELECT "resetSeals" FROM "Directory" WHERE id = $1`, id);
    expect(d.resetSeals).toEqual({ [keys.home]: SEAL(1) });
    // A copy that comes back for a connector that left the binding meanwhile is not kept.
    await owner.$executeRawUnsafe(`DELETE FROM "DirectoryConnector" WHERE "directoryId" = $1 AND "connectorId" = $2`, id, lab);
    expect(await withTenant(tA, () => reshare.saveReconcileCopies(mine, new Map([[0, { [keys.lab]: SEAL(2) }]])))).toBe(0);
    await owner.$executeRawUnsafe(`UPDATE "Directory" SET "resetUsername" = '', "resetSeals" = NULL WHERE id = $1`, id);
  });

  it("scopes mappings to their directory", async () => {
    const mappings = await import("@/lib/directory/mappings");
    const id = (await dirId())!;
    const second = await withTenant(tA, () => config.saveDirectory(null, { name: "CSS Lab", enabled: true, domain: "css.lab", netbiosName: "CSS", upnSuffixes: [], emailDomains: [], userAttribute: "mail", priority: 100, host: "dc.css.lab", port: 636, security: "LDAPS", insecureSkipVerify: false, caCertPem: "", baseDN: "DC=css,DC=lab", bindDN: "svc@css.lab", connectorIds: [cw] }));
    expect(second.ok).toBe(true);
    const cssId = (second as { id: string }).id;
    const add = (directoryId: string) => withTenant(tA, () => mappings.createGroupMapping({ directoryId, groupDN: "Domain Admins", kind: "ROLE", role: "ADMIN", siteId: null, enabled: true }));
    expect(await add(id)).toEqual({ ok: true });
    expect(await add(cssId)).toEqual({ ok: true }); // the same name in another directory is another group
    expect((await add(id)).ok).toBe(false); // a duplicate within one directory is not
    const lite = await withTenant(tA, () => mappings.listGroupMappingsLite(cssId));
    expect(lite.map((m) => m.groupDN)).toEqual(["Domain Admins"]);
    // Another tenant cannot attach a mapping to this directory.
    expect((await withTenant(tB, () => mappings.createGroupMapping({ directoryId: id, groupDN: "X", kind: "ROLE", role: "ADMIN", siteId: null, enabled: true }))).ok).toBe(false);
    await withTenant(tA, () => config.deleteDirectory(cssId));
  });

  it("deleting the last directory releases its people, and the next migrate does not bring it back", async () => {
    const id = (await dirId())!;
    const gone = await withTenant(tA, () => config.deleteDirectory(id));
    expect(gone).toEqual({ name: "acme.local", users: 1 });
    const [u] = await owner.$queryRawUnsafe<{ directoryManaged: boolean; directoryId: string | null }[]>(`SELECT "directoryManaged", "directoryId" FROM "User" WHERE id = $1`, `u-${suffix}`);
    expect(u).toEqual({ directoryManaged: false, directoryId: null });
    await owner.$executeRawUnsafe(PARK);
    await owner.$executeRawUnsafe(MIGRATION);
    expect(await dirId()).toBeUndefined();
  });
});
