-- Runs BEFORE `prisma db push` (migrate entrypoint). Idempotent.
--
-- Every table gains a tenantId column (default 'default') with an FK to Tenant.
-- `db push` backfills existing rows to 'default' and then validates that FK, so
-- the Tenant('default') row must already exist — but db push creates the Tenant
-- table empty in the same pass. This seeds it first so the FK validates.
CREATE TABLE IF NOT EXISTS "Tenant" (
  "id"        text PRIMARY KEY,
  "slug"      text UNIQUE NOT NULL,
  "name"      text NOT NULL,
  "status"    text NOT NULL DEFAULT 'ACTIVE',
  "createdAt" timestamptz NOT NULL DEFAULT now()
);

-- Unique columns on Tenant are created here too, before the two seed rows go
-- in. Added later by `db push`, a unique constraint on a table that already has
-- rows is a "possible data loss" warning, and db push without
-- --accept-data-loss refuses it: every fresh install stopped at this step from
-- 2026-09-21 (captivoOrgId) until 2.92.1. The names are Prisma's, so on an
-- existing database these are no-ops and db push sees nothing to change.
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "captivoOrgId" text;
CREATE UNIQUE INDEX IF NOT EXISTS "Tenant_captivoOrgId_key" ON "Tenant" ("captivoOrgId");

INSERT INTO "Tenant" ("id", "slug", "name")
VALUES ('default', 'default', 'Default')
ON CONFLICT ("id") DO NOTHING;

-- Reserved control-plane tenant. Platform super-admins live here; the platform
-- console host (platform.<accessDomain>) resolves to it. Harmless on self-host
-- (the flag is off, so nothing addresses it).
INSERT INTO "Tenant" ("id", "slug", "name")
VALUES ('platform', 'platform', 'Platform')
ON CONFLICT ("id") DO NOTHING;
