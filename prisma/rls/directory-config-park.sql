-- Legacy directory, part 1 of 2: move the old single-directory table
-- ("DirectoryConfig", superseded by Directory in 2.92.0) out of the public
-- schema, into captivo_legacy. Runs BEFORE `prisma db push`, as the table owner.
-- Plain SQL, one statement, so the integration test can run it.
--
-- Why: the model is gone from schema.prisma, and `db push` would drop a table it
-- no longer knows. It refuses that while the table has rows (we never pass
-- --accept-data-loss), so every upgrade would stop here. Parked outside public,
-- db push does not see it; prisma/rls/directories.sql, after db push (Directory
-- then exists on every upgrade path, also one from before 2.92.0), copies any
-- tenant that has no directory yet and only then drops the table.
--
-- Idempotent:
--   - no public table: nothing to do (fresh install, or already parked/dropped);
--   - public table and nothing parked: the table is moved as it is;
--   - both (a rollback to an older release ran db push in between, which made
--     an empty public table again): rows of tenants the parked table lacks are
--     added to it, then the public one is dropped.
-- Before moving, its foreign keys are dropped (db push may reshape Tenant or
-- Connector, and a constraint from outside public must not stand in the way),
-- and every column the copy reads is ensured with the old default, so an
-- install that skipped releases still has the shape the copy expects.
DO $$
DECLARE
  r record;
BEGIN
  IF to_regclass('public."DirectoryConfig"') IS NULL THEN
    RETURN;
  END IF;

  FOR r IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public."DirectoryConfig"'::regclass AND contype = 'f'
  LOOP
    EXECUTE format('ALTER TABLE public."DirectoryConfig" DROP CONSTRAINT %I', r.conname);
  END LOOP;

  -- Quiet: on a current install every column exists and each would say so.
  PERFORM set_config('client_min_messages', 'warning', true);
  ALTER TABLE public."DirectoryConfig"
    ADD COLUMN IF NOT EXISTS "tenantId" text NOT NULL DEFAULT 'default',
    ADD COLUMN IF NOT EXISTS "enabled" boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "connectorId" text,
    ADD COLUMN IF NOT EXISTS "host" text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS "port" integer NOT NULL DEFAULT 389,
    ADD COLUMN IF NOT EXISTS "security" text NOT NULL DEFAULT 'STARTTLS',
    ADD COLUMN IF NOT EXISTS "insecureSkipVerify" boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "caCertPem" text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS "baseDN" text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS "bindDN" text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS "bindPassword" text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS "resetUsername" text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS "resetSeals" jsonb,
    ADD COLUMN IF NOT EXISTS "lastTestedAt" timestamp(3),
    ADD COLUMN IF NOT EXISTS "lastTestOk" boolean,
    ADD COLUMN IF NOT EXISTS "lastTestDetail" text,
    ADD COLUMN IF NOT EXISTS "createdAt" timestamp(3) NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS "updatedAt" timestamp(3) NOT NULL DEFAULT now();
  PERFORM set_config('client_min_messages', 'notice', true);

  CREATE SCHEMA IF NOT EXISTS captivo_legacy;

  IF to_regclass('captivo_legacy."DirectoryConfig"') IS NULL THEN
    ALTER TABLE public."DirectoryConfig" SET SCHEMA captivo_legacy;
    RAISE NOTICE 'directories: parked the legacy DirectoryConfig table for the copy after db push';
  ELSE
    INSERT INTO captivo_legacy."DirectoryConfig" (
      "tenantId", "enabled", "connectorId", "host", "port", "security", "insecureSkipVerify", "caCertPem",
      "baseDN", "bindDN", "bindPassword", "resetUsername", "resetSeals",
      "lastTestedAt", "lastTestOk", "lastTestDetail", "createdAt", "updatedAt"
    )
    SELECT p."tenantId", p."enabled", p."connectorId", p."host", p."port", p."security", p."insecureSkipVerify", p."caCertPem",
           p."baseDN", p."bindDN", p."bindPassword", p."resetUsername", p."resetSeals"::jsonb,
           p."lastTestedAt", p."lastTestOk", p."lastTestDetail", p."createdAt", p."updatedAt"
      FROM public."DirectoryConfig" p
     WHERE NOT EXISTS (SELECT 1 FROM captivo_legacy."DirectoryConfig" l WHERE l."tenantId" = p."tenantId");
    DROP TABLE public."DirectoryConfig";
    RAISE NOTICE 'directories: merged a second legacy DirectoryConfig table into the parked one';
  END IF;
END $$;
