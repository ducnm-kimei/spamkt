-- S15-22b: customers.source may leave 'zalo_sync' (friend-list customers, S15-15e) exactly once:
-- to 'zalo' on a customer 1-1 message, to 'booking' on an appointment. Owner decision 12/12/2026.
-- spa_app gets UPDATE on the single column "source"; the BEFORE UPDATE trigger allows only
-- zalo_sync -> zalo|booking on a live (not merged) row, so zalo|manual|booking|import are never
-- overwritten and nothing reverts. Violations raise 23514 (same code as the CHECK customers_source).
-- No SECURITY DEFINER, no other grant, no data change.
-- Rollback: DROP TRIGGER "source_guard" ON customers; DROP FUNCTION "public"."customers_source_guard"(); REVOKE UPDATE ("source") ON customers FROM spa_app;
CREATE FUNCTION "public"."customers_source_guard"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 IF NEW.source IS NOT DISTINCT FROM OLD.source THEN RETURN NEW; END IF;
 IF OLD.source = 'zalo_sync' AND NEW.source IN ('zalo', 'booking')
    AND OLD.merged_into_id IS NULL AND NEW.merged_into_id IS NULL THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'customers.source may only move from zalo_sync to zalo or booking on a live customer' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."customers_source_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "source_guard" BEFORE UPDATE OF "source" ON "public"."customers" FOR EACH ROW EXECUTE FUNCTION "public"."customers_source_guard"();
--> statement-breakpoint
GRANT UPDATE ("source") ON TABLE "customers" TO spa_app;
