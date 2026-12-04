-- Per-device sign-out (2.95.0): sign-ins that Captivo ID cannot end one device
-- at a time are removed. Runs AFTER `prisma db push` (the mobileVia column
-- exists), as the table owner (RLS does not apply). Plain SQL, no psql
-- meta-commands. Idempotent: every sign-in made from 2.95.0 on is kept.
--
-- 1. Console sign-ins through Captivo ID that carry no `sid` (made before
--    back-channel logout, 2.94.0): a logout token can never name them.
--    lib/auth/session.ts refuses them too.
-- 2. App sign-ins from before 2.95.0: they kept no record of the console
--    sign-in they were handed from, so closing the phone's session at Captivo
--    ID could not reach them. lib/mobile/session.ts refuses them too. The
--    agent sessions that only carry tickets (lib/agent/session.ts, user agent
--    "agent-api") are not app sign-ins and stay.
--
-- Tickets hang off the row: database tickets go with it (ON DELETE CASCADE),
-- and the data plane ends the SSH/RDP tickets and browser sessions of a
-- sign-in that no longer exists at its next check (within a minute).
DELETE FROM "Session" WHERE "idp" = 'captivo_id' AND "idpSid" IS NULL;
DELETE FROM "Session" WHERE "mobile" AND "mobileVia" IS NULL AND "userAgent" IS DISTINCT FROM 'agent-api';
