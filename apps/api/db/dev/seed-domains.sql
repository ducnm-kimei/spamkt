-- DEVELOPMENT ONLY: `SEED_ALLOW=dev make seed`, step 2 of 2 (S0-09c, owner decision 1(a) on #108).
-- Maps demo.spa.localhost to the demo tenant that step 1 (apps/api/src/seed.ts, as spa_app) created.
-- Run by psql -v ON_ERROR_STOP=1 as spa_migrator (owner of tenant_domains) in the Compose `migrate`
-- service, the only container holding that password; no application code connects as spa_migrator.
-- Fixed SQL, no variables. Rerun-safe: an existing identical mapping is a no-op.
-- Refuses (RAISE, nothing written) on any database other than the dev one `spamkt`, and when the
-- hostname already belongs to another tenant (no takeover). The tenant must exist (FK, 23503): step
-- 1 runs first. Ids: DEMO_FIXTURE in apps/api/src/dev-seed.ts; README "Dữ liệu demo".
-- One DO statement, so apps/api/test/db/seed-domains.test.sql can EXECUTE this file's text.
DO $seed$
DECLARE
	demo_tenant constant uuid := '0199f000-0000-7000-8000-00000000d001';
	demo_host constant text := 'demo.spa.localhost';
	owner_id uuid;
BEGIN
	IF current_database() <> 'spamkt' THEN
		RAISE EXCEPTION 'seed-domains: DEV ONLY, refused on database %', current_database()
			USING ERRCODE = 'insufficient_privilege';
	END IF;
	INSERT INTO public.tenant_domains (id, tenant_id, hostname)
		VALUES ('0199f000-0000-7000-8000-00000000d201', demo_tenant, demo_host)
		ON CONFLICT (hostname) DO NOTHING;
	-- A new statement, so a new READ COMMITTED snapshot: it sees a concurrent run's committed row.
	SELECT d.tenant_id INTO owner_id FROM public.tenant_domains AS d WHERE d.hostname = demo_host;
	IF owner_id IS DISTINCT FROM demo_tenant THEN
		RAISE EXCEPTION 'seed-domains: SEED_DOMAIN_CONFLICT, the hostname belongs to another tenant'
			USING ERRCODE = 'unique_violation';
	END IF;
	RAISE NOTICE 'seed-domains: demo.spa.localhost -> %', demo_tenant;
END
$seed$;
