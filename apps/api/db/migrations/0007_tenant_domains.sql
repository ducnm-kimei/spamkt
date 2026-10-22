-- Hand-edited (S0-09a; owner decision 22/10, option a; CLAUDE.md invariant 1, tenant-data skill).
-- tenant_domains is the global Host → tenant routing directory: it is read BEFORE any tenant context
-- exists, so it is the one table with a tenant_id and no RLS (RLS_EXEMPT in
-- test/db/rls-safety.test.ts). It holds only hostname → tenant_id (+ id, timestamps). spa_app gets
-- NO privilege on it; its only access is public.lookup_tenant(host) below.
-- The tenant FK that drizzle-kit emits as ALTER TABLE ... ADD CONSTRAINT is declared inside CREATE
-- TABLE instead (same constraint, same name, matching the snapshot): see 0001.
CREATE TABLE "tenant_domains" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"hostname" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_domains_hostname_key" UNIQUE("hostname"),
	CONSTRAINT "tenant_domains_hostname_canonical" CHECK (char_length("tenant_domains"."hostname") <= 253 AND "tenant_domains"."hostname" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$' AND "tenant_domains"."hostname" !~ '\.[0-9]+$'),
	CONSTRAINT "tenant_domains_tenant_fk" FOREIGN KEY ("tenant_id","tenant_id") REFERENCES "public"."tenants"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
-- ===== Hand-written below.
-- No privilege for anyone but the owner (spa_migrator): no grant to spa_app, spa_relay or PUBLIC
-- (none exists; the REVOKE makes that explicit). The safety net fails if spa_app ever gets one
-- without an RLS policy or a GLOBAL_TABLES review.
REVOKE ALL ON TABLE "tenant_domains" FROM PUBLIC;
--> statement-breakpoint
-- The only way spa_app reads the directory. SECURITY DEFINER runs as the owner spa_migrator (not a
-- superuser, NOBYPASSRLS; tenant_domains has no RLS, so nothing is bypassed and no tenant table is
-- read). Hardening:
--   - SET search_path = pg_catalog: no object of the caller's choosing (pg_temp, public, ...) can be
--     resolved; the table and the operator are schema-qualified anyway.
--   - the argument is referenced as $1, never by its bare name, so no column can shadow it.
--   - static SQL, exact equality on the canonical hostname, no dynamic SQL, no pattern matching: the
--     caller learns the tenant UUID of one exact registered hostname, or NULL. No hostname list, no
--     prefix probing, no other column. STRICT: NULL in, NULL out.
--   - EXECUTE revoked from PUBLIC (also the 010-roles.sh default ACL) and granted to spa_app alone.
-- LANGUAGE sql with a SET clause is never inlined, so it always runs with these settings.
CREATE FUNCTION public.lookup_tenant(host text) RETURNS uuid
	LANGUAGE sql STABLE STRICT SECURITY DEFINER PARALLEL SAFE
	SET search_path = pg_catalog
	AS $$ SELECT d.tenant_id FROM public.tenant_domains AS d WHERE d.hostname OPERATOR(pg_catalog.=) $1 $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.lookup_tenant(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.lookup_tenant(text) TO spa_app;
