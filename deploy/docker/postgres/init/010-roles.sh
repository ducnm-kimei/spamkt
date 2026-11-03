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
#   spa_relay     LOGIN, the outbox relay (S0-08): same attributes and CONNECT + USAGE as spa_app;
#                 migration 0006 grants it SELECT + UPDATE(published_at) on outbox_events, nothing
#                 else. The one documented cross-tenant exception (tenant-data skill), never BYPASSRLS.
#   spa_platform  LOGIN, the Super Admin role (CLAUDE.md invariant 1 exception 3): same attributes,
#                 CONNECT + USAGE and checks as spa_app; migration 0008 granted it INSERT on tenants
#                 and SELECT, INSERT, DELETE on tenant_domains; today (0027, 0029, 0030) it keeps
#                 SELECT of the directory columns and of tenant_domains, no direct write at all.
#                 Never BYPASSRLS; tenant changes go through the approved SECURITY DEFINER functions.
#   spa_gateway   LOGIN, the Zalo gateway (S2-07a): same attributes and CONNECT + USAGE as spa_app;
#                 migration 0037 grants only EXECUTE on the listing function plus column grants
#                 on channel_accounts and tenant_encryption_keys. Owns nothing, never BYPASSRLS.
#
# Drift policy: role attributes and privileges on what this script manages (the database, schema
# public, the EXECUTE default for spa_migrator's functions) are re-applied every run, so drift there
# self-heals. Anything else (memberships, ownership, CREATE on other schemas, other default
# privileges) is only checked: the run fails loudly and rolls back, and a person fixes it by hand.
#
# Passwords come from the container environment and reach SQL only through psql's \getenv and
# :'var' literal quoting: never interpolated by the shell, never on a command line, never echoed.
# Statement logging is switched off for the transaction and psql prints terse errors, so a failing
# ALTER ROLE ... PASSWORD does not put the password in the server log or on stderr.
set -eu

: "${SPA_APP_PASSWORD:?SPA_APP_PASSWORD is not set}"
: "${SPA_MIGRATOR_PASSWORD:?SPA_MIGRATOR_PASSWORD is not set}"
: "${SPA_RELAY_PASSWORD:?SPA_RELAY_PASSWORD is not set}"
: "${SPA_PLATFORM_PASSWORD:?SPA_PLATFORM_PASSWORD is not set}"
: "${SPA_GATEWAY_PASSWORD:?SPA_GATEWAY_PASSWORD is not set}"

psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 \
  --username "${POSTGRES_USER:-postgres}" --dbname "${POSTGRES_DB:-spamkt}" <<'SQL'
\set VERBOSITY terse
\set SHOW_CONTEXT never
\getenv app_password SPA_APP_PASSWORD
\getenv migrator_password SPA_MIGRATOR_PASSWORD
\getenv relay_password SPA_RELAY_PASSWORD
\getenv platform_password SPA_PLATFORM_PASSWORD
\getenv gateway_password SPA_GATEWAY_PASSWORD

BEGIN;
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';
SET LOCAL log_min_duration_statement = -1;
SET LOCAL log_transaction_sample_rate = 0;

SELECT format('CREATE ROLE %I', r)
FROM unnest(ARRAY['spa_migrator', 'spa_app', 'spa_relay', 'spa_platform', 'spa_gateway']) AS r
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \gexec

ALTER ROLE spa_migrator WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  INHERIT PASSWORD :'migrator_password';
ALTER ROLE spa_app WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  INHERIT PASSWORD :'app_password';
ALTER ROLE spa_relay WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  INHERIT PASSWORD :'relay_password';
ALTER ROLE spa_platform WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  INHERIT PASSWORD :'platform_password';
ALTER ROLE spa_gateway WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  INHERIT PASSWORD :'gateway_password';

-- Nothing reaches the database or schema through PUBLIC; each role gets exactly what it needs.
REVOKE ALL ON DATABASE :"DBNAME" FROM PUBLIC;
REVOKE CREATE, TEMPORARY ON DATABASE :"DBNAME" FROM spa_app, spa_relay, spa_platform, spa_gateway;
GRANT CONNECT ON DATABASE :"DBNAME" TO spa_app, spa_relay, spa_platform, spa_gateway;
-- CREATE on the database lets migration tooling create its own bookkeeping schema.
GRANT CONNECT, CREATE ON DATABASE :"DBNAME" TO spa_migrator;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM spa_app, spa_relay, spa_platform, spa_gateway;
GRANT USAGE ON SCHEMA public TO spa_app, spa_relay, spa_platform, spa_gateway;
GRANT USAGE, CREATE ON SCHEMA public TO spa_migrator;
-- Functions created by migrations are not callable by spa_app without an explicit GRANT.
ALTER DEFAULT PRIVILEGES FOR ROLE spa_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Check, do not assume: fail loudly on drift this script does not manage (see policy above).
DO $check$
DECLARE
  migrator oid := (SELECT oid FROM pg_roles WHERE rolname = 'spa_migrator');
  -- The runtime roles (spa_app, spa_relay, spa_platform, spa_gateway) get the same checks: none may own,
  -- create or inherit anything.
  low oid[] := ARRAY(SELECT oid FROM pg_roles
                     WHERE rolname IN ('spa_app', 'spa_relay', 'spa_platform', 'spa_gateway'));
  bad text;
BEGIN
  SELECT string_agg(rolname, ', ') INTO bad FROM pg_roles WHERE oid = ANY (low)
    AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication OR NOT rolcanlogin);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '% has elevated role attributes', bad;
  END IF;
  SELECT string_agg(pg_get_userbyid(member) || ' in ' || pg_get_userbyid(roleid), ', ') INTO bad
  FROM pg_auth_members WHERE member = ANY (low || migrator);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'application roles must not be members of other roles (%); revoke by hand', bad;
  END IF;
  SELECT string_agg(DISTINCT pg_get_userbyid(d.refobjid), ', ') INTO bad FROM pg_shdepend d
  WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = ANY (low) AND d.deptype = 'o'
    AND d.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '% owns database objects; reassign them to spa_migrator by hand', bad;
  END IF;
  -- Each offender is named with its role: "spa_relay: schema public", "spa_app: database CREATE".
  SELECT string_agg(e, ', ') INTO bad FROM (
    SELECT pg_get_userbyid(r) || ': schema ' || nspname AS e
    FROM pg_namespace, unnest(low) AS r
    WHERE nspname NOT IN ('pg_catalog', 'information_schema') AND nspname NOT LIKE 'pg\_toast%'
      AND nspname NOT LIKE 'pg\_temp%' AND has_schema_privilege(r, oid, 'CREATE')
    UNION ALL
    SELECT pg_get_userbyid(r) || ': database ' || p
    FROM unnest(low) AS r, unnest(ARRAY['CREATE', 'TEMPORARY']) AS p
    WHERE has_database_privilege(r, current_database(), p)) AS offenders;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'application roles can still create objects (%); revoke by hand', bad;
  END IF;
  -- Default privileges must never hand anything to a runtime role, nor tables/sequences/
  -- functions that spa_migrator creates to PUBLIC: every grant is explicit, per object, in a migration.
  IF EXISTS (SELECT 1 FROM pg_default_acl a, aclexplode(a.defaclacl) e
             WHERE e.grantee = ANY (low)
                OR (a.defaclrole = migrator AND e.grantee = 0 AND a.defaclobjtype IN ('r', 'S', 'f'))) THEN
    RAISE EXCEPTION 'default privileges grant to a runtime role or PUBLIC; remove them by hand';
  END IF;
END
$check$;

COMMIT;
SQL

echo "010-roles: spa_migrator, spa_app, spa_relay, spa_platform and spa_gateway provisioned"
