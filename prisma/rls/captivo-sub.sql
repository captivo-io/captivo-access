-- One identity centre, backfill: a user with a live Captivo ID sign-in has a
-- Captivo identity, so record its account (User.captivoSub) now instead of at
-- their next Captivo ID sign-in (lib/auth/id-linked.ts). Runs AFTER
-- `prisma db push` (the column exists), as the table owner (RLS does not
-- apply). Plain SQL, no psql meta-commands.
--
-- Idempotent: only users whose captivoSub is still empty are touched, and
-- from their newest Captivo ID sign-in. Users the centre already reported a
-- role for (centerRole) are linked without it; this adds the rest, such as a
-- console-invited person who signs in with Captivo. Nothing is disabled here:
-- local credentials are retired at the first refused local sign-in.
UPDATE "User" u
SET "captivoSub" = s."idpSub"
FROM (
  SELECT DISTINCT ON ("userId") "userId", "idpSub"
  FROM "Session"
  WHERE "idp" = 'captivo_id' AND "idpSub" IS NOT NULL
  ORDER BY "userId", "createdAt" DESC
) s
WHERE u."id" = s."userId" AND u."captivoSub" IS NULL;
