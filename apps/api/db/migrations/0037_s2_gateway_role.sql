-- S2-07a; erd.md §2.1, decision 14; Q-21 (a); CLAUDE.md invariants 1, 5, 7.
-- Hand-written, no schema snapshot. spa_gateway is provisioned by 010-roles.sh, owns nothing,
-- and receives only the column grants below plus EXECUTE on the account directory.
-- No policy is added: FORCE RLS applies to the owner spa_migrator too. The directory loops over
-- tenant_domains (routing table without RLS), reading each tenant under normal tenant_isolation.
-- Every provisioned tenant has a default domain (0025); the approved removal function refuses
-- that domain (0028), and runtime roles cannot DELETE domains directly (0030).
-- Rollback (one transaction, as spa_migrator):
-- BEGIN; DROP FUNCTION "public"."gateway_list_channel_accounts"();
-- REVOKE SELECT ("desired_state", "id", "kind", "lifecycle", "self_uid", "session_enc", "session_key_version", "tenant_id"), UPDATE ("display_name", "self_uid", "session_enc", "session_key_version", "updated_at") ON TABLE "public"."channel_accounts" FROM spa_gateway;
-- REVOKE SELECT ("created_at", "dek_kcv", "id", "key_version", "master_key_kcv", "master_key_version", "tenant_id", "wrapped_dek_enc") ON TABLE "public"."tenant_encryption_keys" FROM spa_gateway;
-- REVOKE SELECT ("tenant_id") ON TABLE "public"."tenant_index_keys" FROM spa_gateway; COMMIT;
GRANT SELECT ("desired_state", "id", "kind", "lifecycle", "self_uid", "session_enc", "session_key_version", "tenant_id") ON TABLE "public"."channel_accounts" TO spa_gateway;
--> statement-breakpoint
GRANT UPDATE ("display_name", "self_uid", "session_enc", "session_key_version", "updated_at") ON TABLE "public"."channel_accounts" TO spa_gateway;
--> statement-breakpoint
GRANT SELECT ("created_at", "dek_kcv", "id", "key_version", "master_key_kcv", "master_key_version", "tenant_id", "wrapped_dek_enc") ON TABLE "public"."tenant_encryption_keys" TO spa_gateway;
--> statement-breakpoint
-- Existing keys only: the index-key existence probe needs tenant_id, never index key material.
GRANT SELECT ("tenant_id") ON TABLE "public"."tenant_index_keys" TO spa_gateway;
--> statement-breakpoint
CREATE FUNCTION "public"."gateway_list_channel_accounts"()
 RETURNS TABLE (tenant_id uuid, channel_account_id uuid, desired_state text)
 LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 t uuid;
BEGIN
 IF COALESCE(pg_catalog.current_setting('app.tenant_id', true), '') <> '' THEN
  RAISE EXCEPTION 'gateway_list_channel_accounts must run without a tenant context' USING ERRCODE = '42501';
 END IF;
 FOR t IN SELECT DISTINCT d.tenant_id FROM public.tenant_domains d ORDER BY 1 LOOP
  PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
  RETURN QUERY SELECT a.tenant_id, a.id, a.desired_state
   FROM public.channel_accounts a
   WHERE a.tenant_id = t AND a.lifecycle = 'active' AND a.kind = 'zalo_personal'
   ORDER BY a.id;
 END LOOP;
 PERFORM pg_catalog.set_config('app.tenant_id', '', true);
 RETURN;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."gateway_list_channel_accounts"() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "public"."gateway_list_channel_accounts"() TO spa_gateway;
