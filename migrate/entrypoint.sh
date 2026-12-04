#!/bin/sh
# One-shot schema migration. Seeds the default tenant so the tenantId FKs
# validate, then applies the schema. Phase 0b will append the RLS bootstrap.
set -e
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rls/pre-push.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rls/transform-0b1.sql
# Legacy directory: park the old DirectoryConfig table outside public, so db push
# (which no longer knows it) does not refuse the upgrade over its rows.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rls/directory-config-park.sql
./node_modules/.bin/prisma db push --schema=prisma/schema.prisma
# Legacy directory: copy each tenant without a directory into Directory, then drop the parked table.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rls/directories.sql
# Captivo ID linkage: record the Captivo account of users with a live Captivo ID sign-in.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rls/captivo-sub.sql
# Per-device sign-out: remove sign-ins Captivo ID cannot end one device at a time.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rls/legacy-sign-ins.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v app_password="${APP_DB_PASSWORD:-}" -f prisma/rls/bootstrap.sql
