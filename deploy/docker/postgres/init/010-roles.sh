#!/bin/sh
# Provision the least-privilege application roles (CLAUDE.md invariant 1). DEV/CI stack only.
#
# Runs as the postgres superuser INSIDE the postgres container, never from an app service:
#   - fresh volume: the image entrypoint runs it from /docker-entrypoint-initdb.d;
#   - existing volume: `make migrate` runs it via `docker compose exec` (init scripts never re-run).
# Idempotent: creates missing roles, then (re)applies attributes, passwords and grants.
#
#   spa_migrator  LOGIN, may create objects in schema public; owns schema objects (S0-02b migrations).
#   spa_app       LOGIN, used by api/worker/tools; NOSUPERUSER NOBYPASSRLS, owns nothing,
#                 CONNECT + USAGE only (table grants come per table with each migration).
#
# Passwords come from the container environment and reach SQL only through psql's \getenv and
# :'var' literal quoting: never interpolated by the shell, never on a command line, never echoed.
set -eu

: "${SPA_APP_PASSWORD:?SPA_APP_PASSWORD is not set}"
: "${SPA_MIGRATOR_PASSWORD:?SPA_MIGRATOR_PASSWORD is not set}"

psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 \
  --username "${POSTGRES_USER:-postgres}" --dbname "${POSTGRES_DB:-spamkt}" <<'SQL'
\getenv app_password SPA_APP_PASSWORD
\getenv migrator_password SPA_MIGRATOR_PASSWORD
\set dbname :DBNAME

BEGIN;

SELECT format('CREATE ROLE %I', r) FROM unnest(ARRAY['spa_migrator', 'spa_app']) AS r
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \gexec

ALTER ROLE spa_migrator WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  INHERIT PASSWORD :'migrator_password';
ALTER ROLE spa_app WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  INHERIT PASSWORD :'app_password';

-- Nothing reaches the database or schema through PUBLIC; each role gets exactly what it needs.
REVOKE ALL ON DATABASE :"dbname" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"dbname" TO spa_app;
-- CREATE on the database lets migration tooling create its own bookkeeping schema.
GRANT CONNECT, CREATE ON DATABASE :"dbname" TO spa_migrator;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM spa_app;
GRANT USAGE ON SCHEMA public TO spa_app;
GRANT USAGE, CREATE ON SCHEMA public TO spa_migrator;

-- Check, do not assume: fail loudly if an existing volume carries privilege drift for spa_app.
DO $check$
DECLARE
  app oid := (SELECT oid FROM pg_roles WHERE rolname = 'spa_app');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE oid = app AND (rolsuper OR rolbypassrls OR rolcreatedb
             OR rolcreaterole OR rolreplication OR NOT rolcanlogin)) THEN
    RAISE EXCEPTION 'spa_app has elevated role attributes';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = app) THEN
    RAISE EXCEPTION 'spa_app is a member of another role; revoke it by hand';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_shdepend d
             WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = app AND d.deptype = 'o'
               AND d.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))) THEN
    RAISE EXCEPTION 'spa_app owns database objects; reassign them to spa_migrator by hand';
  END IF;
  IF has_schema_privilege(app, 'public', 'CREATE')
     OR has_database_privilege(app, current_database(), 'CREATE')
     OR has_database_privilege(app, current_database(), 'TEMPORARY') THEN
    RAISE EXCEPTION 'spa_app can still create objects';
  END IF;
END
$check$;

COMMIT;
SQL

echo "010-roles: spa_migrator and spa_app provisioned"
