-- Legacy directory, part 2 of 2: copy each tenant's single DirectoryConfig
-- (parked in captivo_legacy by directory-config-park.sql, before db push) into
-- the Directory / DirectoryConnector tables, then drop it. Runs AFTER
-- `prisma db push` (the new tables exist) and BEFORE bootstrap.sql, as the table
-- owner (RLS does not apply). Plain SQL, one statement, so the integration test
-- can run it.
--
-- Atomic and idempotent: one DO block, so the table is dropped only together
-- with a complete copy; if anything fails, nothing changes and the next migrate
-- tries again. A tenant is copied only when it has no Directory at all: one that
-- already has directories (every cloud tenant since 2.92.0) keeps them as they
-- are, and its legacy row is dropped unread. The Directory id is derived from
-- the tenant id, so a copy can never be made twice.
--
-- What one copy does, per tenant:
--   1. A Directory with every connection field copied. Its domain and name come
--      from the DC= parts of the base DN ("DC=acme,DC=local" -> "acme.local"),
--      the NetBIOS name from a "NETBIOS\user" reset or bind account, an extra
--      UPN suffix from a "user@suffix" bind account. Users are looked up by
--      mail, exactly as before.
--   2. A DirectoryConnector for the connector the old row named, if it still
--      exists in the same tenant.
--   3. The reset account's seals pruned to the keys of that connector. Before
--      2.92.0 the console sealed it to every connector of the tenant, including
--      ones in other networks; now only a bound connector may hold it.
--   4. Back-fill: the tenant's group mappings without a directory, and its
--      directory-managed users (not the Captivo Support account), point at it.
--      VaultCredential.directoryId stays NULL: rotation works it out by rule.
DO $$
DECLARE
  c record;
  dir_id text;
  dom text;
  netbios text;
  upn text;
  keep_keys text[];
  pruned jsonb;
  legacy_rows bigint;
BEGIN
  -- Nothing parked: a fresh install, or already done. No Directory table (db
  -- push did not run): leave the parked table for the next migrate.
  IF to_regclass('captivo_legacy."DirectoryConfig"') IS NULL OR to_regclass('public."Directory"') IS NULL THEN
    RETURN;
  END IF;

  FOR c IN
    SELECT dc.* FROM captivo_legacy."DirectoryConfig" dc
    WHERE NOT EXISTS (SELECT 1 FROM "Directory" d WHERE d."tenantId" = dc."tenantId")
    ORDER BY dc."tenantId"
  LOOP
    dir_id := 'dir_' || md5(c."tenantId");

    SELECT lower(string_agg(trim(m.v[1]), '.' ORDER BY m.ord))
      INTO dom
      FROM regexp_matches(c."baseDN", '(?:^|,)\s*[dD][cC]\s*=\s*([^,]+)', 'g') WITH ORDINALITY AS m(v, ord);
    IF dom IS NULL OR dom = '' THEN
      dom := nullif(lower(trim(c."host")), '');
    END IF;
    IF dom IS NULL THEN
      dom := 'directory';
    END IF;

    netbios := '';
    IF position(E'\\' IN c."resetUsername") > 1 THEN
      netbios := upper(split_part(c."resetUsername", E'\\', 1));
    ELSIF position(E'\\' IN c."bindDN") > 1 AND position('=' IN c."bindDN") = 0 THEN
      netbios := upper(split_part(c."bindDN", E'\\', 1));
    END IF;
    IF netbios = '.' THEN
      netbios := '';
    END IF;

    upn := NULL;
    IF position('=' IN c."bindDN") = 0 AND position('@' IN c."bindDN") > 0 THEN
      upn := lower(trim(split_part(c."bindDN", '@', 2)));
      IF upn = '' OR upn = dom THEN
        upn := NULL;
      END IF;
    END IF;

    INSERT INTO "Directory" (
      "id", "tenantId", "name", "enabled", "domain", "netbiosName", "upnSuffixes", "emailDomains",
      "userAttribute", "priority", "host", "port", "security", "insecureSkipVerify", "caCertPem",
      "baseDN", "bindDN", "bindPassword", "resetUsername", "resetSeals",
      "lastTestedAt", "lastTestOk", "lastTestDetail", "createdAt", "updatedAt"
    ) VALUES (
      dir_id, c."tenantId", dom, c."enabled", dom, netbios,
      CASE WHEN upn IS NULL THEN '{}'::text[] ELSE ARRAY[upn] END, '{}'::text[],
      'mail', 100, c."host", c."port", c."security", c."insecureSkipVerify", c."caCertPem",
      c."baseDN", c."bindDN", c."bindPassword", c."resetUsername", NULL,
      c."lastTestedAt", c."lastTestOk", c."lastTestDetail", c."createdAt", now()
    )
    ON CONFLICT ("id") DO NOTHING;

    INSERT INTO "DirectoryConnector" ("tenantId", "directoryId", "connectorId", "priority", "createdAt")
    SELECT c."tenantId", dir_id, k.id, 0, now()
      FROM "Connector" k
     WHERE k.id = c."connectorId" AND k."tenantId" = c."tenantId"
    ON CONFLICT DO NOTHING;

    -- 3. Only the bound connector's key keeps a copy of the reset account.
    SELECT coalesce(array_agg(k."vaultPublicKey"), '{}')
      INTO keep_keys
      FROM "Connector" k
      WHERE k.id = c."connectorId" AND k."tenantId" = c."tenantId"
        AND k.status <> 'REVOKED' AND k."vaultPublicKey" IS NOT NULL;
    pruned := NULL;
    IF c."resetSeals" IS NOT NULL AND jsonb_typeof(c."resetSeals"::jsonb) = 'object' THEN
      SELECT jsonb_object_agg(e.key, e.value)
        INTO pruned
        FROM jsonb_each(c."resetSeals"::jsonb) AS e
        WHERE e.key = ANY (keep_keys);
    END IF;
    IF pruned IS NULL OR pruned = '{}'::jsonb THEN
      UPDATE "Directory" SET "resetUsername" = '', "resetSeals" = NULL WHERE id = dir_id;
    ELSE
      UPDATE "Directory" SET "resetSeals" = pruned WHERE id = dir_id;
    END IF;

    -- 4. Back-fill.
    UPDATE "GroupMapping" SET "directoryId" = dir_id
      WHERE "tenantId" = c."tenantId" AND "directoryId" IS NULL;
    UPDATE "User" SET "directoryId" = dir_id
      WHERE "tenantId" = c."tenantId" AND "directoryId" IS NULL AND "directoryManaged" = true
        AND email <> 'platform-support@captivo.local';

    RAISE NOTICE 'directories: copied the directory of tenant % as % (%)', c."tenantId", dir_id, dom;
  END LOOP;

  SELECT count(*) INTO legacy_rows FROM captivo_legacy."DirectoryConfig";
  DROP TABLE captivo_legacy."DirectoryConfig";
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = 'captivo_legacy'::regnamespace) THEN
    DROP SCHEMA captivo_legacy;
  END IF;
  RAISE NOTICE 'directories: dropped the legacy DirectoryConfig table (% rows; every tenant has its Directory)', legacy_rows;
END $$;
