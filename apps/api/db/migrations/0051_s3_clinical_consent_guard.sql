-- S3-12a; erd.md §13, §7 decisions 29, 30; CLAUDE.md invariants 1, 7; tenant-data and
-- db-migration skills. Hand-written, no snapshot (as 0030-0050).
-- Q-28 (1a)+(3a), decided by the project owner on 12/11/2026; OWNER-REPORT S3-04a (1): the
-- safer option. The database refuses a clinical INSERT (and a profile content UPDATE) unless the
-- latest clinical_data consent on the customer's merge lineage (the customer and the profiles
-- merged into it; created_at DESC, id DESC) is granted, and refuses any for a merged customer.
-- The trigger never fires on DELETE: photos stay deletable; spa_app has no DELETE on profiles
-- and notes, so a withdrawn customer's profile is kept. Deletion on the customer's request is
-- left for after S3.
-- The customers row is read FOR SHARE (as customers_merge_guard in 0044): a merge running
-- concurrently either commits first (then this sees merged_into_id) or waits for this write.
-- SECURITY INVOKER: the caller's RLS still applies; NEW.tenant_id, never the session setting.
-- A customer the caller cannot see is left to the FK (and RLS WITH CHECK) to refuse.
-- Only a new INVOKER trigger function and triggers: safe in one transaction.
-- Rollback: BEGIN; DROP TRIGGER "consent_guard" ON "customer_clinical_notes"; DROP TRIGGER "consent_guard" ON "customer_clinical_photos"; DROP TRIGGER "consent_guard" ON "customer_clinical_profiles"; DROP FUNCTION "public"."clinical_consent_guard"(); COMMIT;
CREATE FUNCTION "public"."clinical_consent_guard"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE parent uuid; latest text;
BEGIN
 SELECT c.merged_into_id INTO parent FROM "public"."customers" c
  WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.customer_id FOR SHARE;
 IF NOT FOUND THEN RETURN NEW; END IF;
 IF parent IS NOT NULL THEN
  RAISE EXCEPTION '% may not be written for a merged customer', TG_TABLE_NAME USING ERRCODE = '23514';
 END IF;
 SELECT k.status INTO latest FROM "public"."consents" k
  WHERE k.tenant_id = NEW.tenant_id AND k.kind = 'clinical_data'
   AND k.customer_id IN (SELECT NEW.customer_id UNION ALL
    SELECT c.id FROM "public"."customers" c WHERE c.tenant_id = NEW.tenant_id AND c.merged_into_id = NEW.customer_id)
  ORDER BY k.created_at DESC, k.id DESC LIMIT 1;
 IF latest IS DISTINCT FROM 'granted' THEN
  RAISE EXCEPTION '% needs a granted clinical_data consent', TG_TABLE_NAME USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."clinical_consent_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "consent_guard" BEFORE INSERT ON "public"."customer_clinical_notes" FOR EACH ROW EXECUTE FUNCTION "public"."clinical_consent_guard"();
--> statement-breakpoint
CREATE TRIGGER "consent_guard" BEFORE INSERT ON "public"."customer_clinical_photos" FOR EACH ROW EXECUTE FUNCTION "public"."clinical_consent_guard"();
--> statement-breakpoint
CREATE TRIGGER "consent_guard" BEFORE INSERT OR UPDATE OF "skin_condition_enc", "allergies_enc", "contraindications_enc" ON "public"."customer_clinical_profiles" FOR EACH ROW EXECUTE FUNCTION "public"."clinical_consent_guard"();
