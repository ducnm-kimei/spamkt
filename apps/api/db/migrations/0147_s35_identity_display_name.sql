-- S35-01 (erd.md decision 108; CLAUDE.md invariants 1, 5, 7). Hand-written, no snapshot: data only.
-- Fills blank zalo_uid identity names that phone lookups left, from a safe source only:
--   1. the Zalo name of the contact of the same (account, uid), unless it equals that contact's alias;
--   2. else the customer's display_name (a Zalo name) when the customer is not merged, has exactly
--      one zalo_uid identity (merged profiles included, all accounts), and the name is neither the
--      nickname nor an alias of that contact.
-- Safe to re-run: only blank rows are written. Forward only (a filled name is not told apart from a
-- synced one). Never spa-entered names or aliases.
-- FORCE RLS applies to spa_migrator, so (as in 0097) the tenants are enumerated from
-- customer_identities under a temporary owner-only SELECT policy, dropped in the same block, and each
-- tenant is then updated with app.tenant_id set. DROP POLICY takes an ACCESS EXCLUSIVE lock on
-- customer_identities that is held until the migration transaction commits, so it covers the updates
-- below too.
DO $backfill$
DECLARE
	prev text := pg_catalog.current_setting('app.tenant_id', true);
	t uuid;
	tenant_ids uuid[];
	changed bigint;
	from_contacts bigint := 0;
	from_customer bigint := 0;
	still_blank bigint := 0;
BEGIN
	CREATE POLICY "s35_01_backfill_enumerate" ON public.customer_identities AS PERMISSIVE FOR SELECT TO spa_migrator USING (true);
	PERFORM pg_catalog.set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true);
	SELECT COALESCE(array_agg(DISTINCT i.tenant_id ORDER BY i.tenant_id), '{}') INTO tenant_ids
		FROM public.customer_identities AS i WHERE i.kind = 'zalo_uid';
	DROP POLICY "s35_01_backfill_enumerate" ON public.customer_identities;

	FOREACH t IN ARRAY tenant_ids LOOP
		PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);

		UPDATE public.customer_identities AS i
			SET display_name = pg_catalog.btrim(cc.display_name), updated_at = pg_catalog.now()
			FROM public.channel_contacts AS cc
			WHERE i.tenant_id = t AND i.kind = 'zalo_uid'
				AND NULLIF(pg_catalog.btrim(i.display_name), '') IS NULL
				AND cc.tenant_id = t AND cc.channel_account_id = i.channel_account_id
				AND cc.kind = 'user' AND cc.external_id = i.value
				AND NULLIF(pg_catalog.btrim(cc.display_name), '') IS NOT NULL
				AND pg_catalog.btrim(cc.display_name) IS DISTINCT FROM pg_catalog.btrim(cc.alias_name);
		GET DIAGNOSTICS changed = ROW_COUNT;
		from_contacts := from_contacts + changed;

		UPDATE public.customer_identities AS i
			SET display_name = pg_catalog.btrim(c.display_name), updated_at = pg_catalog.now()
			FROM public.customers AS c
			WHERE i.tenant_id = t AND i.kind = 'zalo_uid'
				AND NULLIF(pg_catalog.btrim(i.display_name), '') IS NULL
				AND c.tenant_id = t AND c.id = i.customer_id AND c.merged_into_id IS NULL
				AND NULLIF(pg_catalog.btrim(c.display_name), '') IS NOT NULL
				AND pg_catalog.btrim(c.display_name) IS DISTINCT FROM pg_catalog.btrim(c.nickname)
				AND NOT EXISTS (SELECT 1 FROM public.channel_contacts AS cc
					WHERE cc.tenant_id = t AND cc.channel_account_id = i.channel_account_id
						AND cc.kind = 'user' AND cc.external_id = i.value
						AND pg_catalog.btrim(cc.alias_name) = pg_catalog.btrim(c.display_name))
				AND (SELECT pg_catalog.count(*) FROM (
						SELECT 1 FROM public.customer_identities AS own
							WHERE own.tenant_id = t AND own.customer_id = c.id AND own.kind = 'zalo_uid'
						UNION ALL
						SELECT 1 FROM public.customers AS m
							JOIN public.customer_identities AS merged
								ON merged.tenant_id = t AND merged.customer_id = m.id AND merged.kind = 'zalo_uid'
							WHERE m.tenant_id = t AND m.merged_into_id = c.id
					) AS uids) = 1;
		GET DIAGNOSTICS changed = ROW_COUNT;
		from_customer := from_customer + changed;

		SELECT still_blank + pg_catalog.count(*) INTO still_blank FROM public.customer_identities AS i
			WHERE i.tenant_id = t AND i.kind = 'zalo_uid'
				AND NULLIF(pg_catalog.btrim(i.display_name), '') IS NULL;
	END LOOP;
	PERFORM pg_catalog.set_config('app.tenant_id', COALESCE(prev, ''), true);
	-- Numbers only. WARNING so that it reaches the Postgres server log at deploy.
	RAISE WARNING 's35_01 identity names: from_contacts=%, from_customer=%, still_blank=%',
		from_contacts, from_customer, still_blank;
END
$backfill$;
