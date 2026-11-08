-- S3-03a; erd.md §2.1, §7 decisions 12, 28, 29, 32, §9;
-- CLAUDE.md invariants 1, 4, 5 (Q-07), 7, 8; tenant-data and db-migration skills.
-- Hand-written, no snapshot (as 0030-0043). Runs in one transaction without data backfill.
-- Nullable/constant-default profile columns are cheap; STORED generated columns rewrite
-- pilot-sized customers and customer_identities under ACCESS EXCLUSIVE locks. CHECK/FK
-- scans and ordinary indexes also lock these pilot-sized tables. The name projection depends on
-- Unicode/collation tables: recompute name_fold and REINDEX after a PostgreSQL major upgrade.
-- No word GIN index: array @> is not leakproof, so RLS prevents its use as an index qual.
-- Stored name_fold/phone_tail avoid non-leakproof functions over Vars in index quals.
-- Prefix queries use name_fold ~>=~ / ~<~ bounds; phone suffix queries use phone_tail =.
-- Word-anywhere search remains a tenant-scoped LIKE filter over name_fold.
-- Set merged_into_id/merged_at first, then move identities/conversations and flatten children.
-- Do not reject new conversations for merged customers: inbound workers must not lose messages.
-- The new self-FK sees only NULL merged_into_id in existing rows. Like 0005, temporarily
-- revoke owner SELECT to force row-wise FK validation instead of a FORCE RLS join;
-- NULL keys skip RI checks. Restore SELECT in this transaction; never relax RLS.
-- Rollback as spa_migrator (destructive: archive merge history first):
-- BEGIN; DROP TABLE "customer_merges";
-- DROP TRIGGER "customer_follows_merge" ON "conversations";
-- DROP TRIGGER "customer_follows_merge" ON "customer_identities";
-- DROP TRIGGER "delete_guard" ON "customer_identities"; DROP TRIGGER "merge_guard" ON "customers";
-- REVOKE UPDATE ("customer_id") ON "conversations" FROM spa_app;
-- REVOKE DELETE, UPDATE ON "customer_identities" FROM spa_app;
-- REVOKE UPDATE ("customer_id", "display_name", "updated_at") ON "customer_identities" FROM spa_app;
-- REVOKE UPDATE ("address", "birth_date", "custom_fields", "full_name", "gender", "merged_at", "merged_into_id", "stage", "tier", "version") ON "customers" FROM spa_app;
-- DROP INDEX "customers_recent_idx";
-- DROP INDEX "customers_branch_recent_idx";
-- DROP INDEX "customers_name_idx";
-- DROP INDEX "customers_tier_idx";
-- DROP INDEX "customers_stage_idx";
-- DROP INDEX "customers_merged_into_idx";
-- DROP INDEX "customer_identities_phone_tail_idx";
-- ALTER TABLE "customer_identities" DROP COLUMN "phone_tail";
-- ALTER TABLE "customers" DROP COLUMN "name_fold";
-- ALTER TABLE "customers" DROP CONSTRAINT "customers_full_name_length", DROP CONSTRAINT "customers_address_length", DROP CONSTRAINT "customers_gender", DROP CONSTRAINT "customers_tier", DROP CONSTRAINT "customers_stage", DROP CONSTRAINT "customers_custom_fields_object", DROP CONSTRAINT "customers_custom_fields_size", DROP CONSTRAINT "customers_not_merged_into_self", DROP CONSTRAINT "customers_merged_pair", DROP CONSTRAINT "customers_version_positive", DROP CONSTRAINT "customers_merged_into_fk",
-- DROP COLUMN "full_name", DROP COLUMN "birth_date", DROP COLUMN "gender", DROP COLUMN "address", DROP COLUMN "tier", DROP COLUMN "stage", DROP COLUMN "custom_fields", DROP COLUMN "merged_into_id", DROP COLUMN "merged_at", DROP COLUMN "version";
-- DROP FUNCTION "public"."customers_merge_guard"(); DROP FUNCTION "public"."customer_follows_merge"();
-- DROP FUNCTION "public"."customer_identities_delete_guard"();
-- DROP FUNCTION "public"."customer_name_fold"(text); COMMIT;
CREATE FUNCTION "public"."customer_name_fold"(text) RETURNS text
 LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
 RETURN pg_catalog.replace(pg_catalog.lower(pg_catalog.regexp_replace(pg_catalog.normalize($1, 'NFD'), '[̀-ͯ]', '', 'g')), 'đ', 'd');
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."customer_name_fold"(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "public"."customer_name_fold"(text) TO spa_app;
--> statement-breakpoint
CREATE FUNCTION "public"."customers_merge_guard"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE parent uuid; previous_target uuid;
BEGIN
 IF NEW.merged_into_id IS NOT DISTINCT FROM OLD.merged_into_id AND NEW.merged_at IS NOT DISTINCT FROM OLD.merged_at THEN RETURN NEW; END IF;
 IF OLD.merged_into_id IS NOT NULL AND NEW.merged_into_id IS NULL THEN
  RAISE EXCEPTION 'customers: a merge cannot be undone' USING ERRCODE = '42501';
 END IF;
 IF OLD.merged_at IS NOT NULL AND NEW.merged_at IS DISTINCT FROM OLD.merged_at THEN
  RAISE EXCEPTION 'customers: merged_at cannot change' USING ERRCODE = '42501';
 END IF;
 IF NEW.merged_into_id IS NULL THEN RETURN NEW; END IF;
 SELECT c.merged_into_id INTO parent FROM "public"."customers" c WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.merged_into_id FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'customers: merge target not found' USING ERRCODE = '23503'; END IF;
 IF OLD.merged_into_id IS NULL THEN
  IF parent IS NOT NULL THEN RAISE EXCEPTION 'customers: target is already merged' USING ERRCODE = '23514'; END IF;
 ELSE
  SELECT c.merged_into_id INTO previous_target FROM "public"."customers" c WHERE c.tenant_id = OLD.tenant_id AND c.id = OLD.merged_into_id FOR SHARE;
  IF previous_target IS DISTINCT FROM NEW.merged_into_id OR parent IS NOT NULL THEN
   RAISE EXCEPTION 'customers: merge target may only follow its parent' USING ERRCODE = '23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."customers_merge_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "public"."customer_follows_merge"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE target uuid;
BEGIN
 IF NEW.customer_id IS NOT DISTINCT FROM OLD.customer_id THEN RETURN NEW; END IF;
 IF OLD.customer_id IS NULL THEN RAISE EXCEPTION '%.customer_id may only move to the merge target', TG_TABLE_NAME USING ERRCODE = '23514'; END IF;
 SELECT c.merged_into_id INTO target FROM "public"."customers" c WHERE c.tenant_id = OLD.tenant_id AND c.id = OLD.customer_id;
 IF target IS NULL OR target IS DISTINCT FROM NEW.customer_id THEN
  RAISE EXCEPTION '%.customer_id may only move to the merge target', TG_TABLE_NAME USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."customer_follows_merge"() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "public"."customer_identities_delete_guard"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 IF OLD.kind <> 'phone' THEN RAISE EXCEPTION 'customer_identities: only phone rows may be deleted' USING ERRCODE = '42501'; END IF;
 RETURN OLD;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."customer_identities_delete_guard"() FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "full_name" text;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "birth_date" date;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "gender" text DEFAULT 'unknown' NOT NULL;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "address" text;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "tier" text DEFAULT 'new' NOT NULL;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "stage" text DEFAULT 'consulting' NOT NULL;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "merged_into_id" uuid;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "merged_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "name_fold" text GENERATED ALWAYS AS ("public"."customer_name_fold"(COALESCE("full_name", "display_name"))) STORED;
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_full_name_length" CHECK (char_length("customers"."full_name") BETWEEN 1 AND 200);
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_address_length" CHECK (char_length("customers"."address") <= 500);
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_gender" CHECK ("customers"."gender" IN ('male', 'female', 'other', 'unknown'));
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_tier" CHECK ("customers"."tier" IN ('new', 'loyal', 'vip'));
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_stage" CHECK ("customers"."stage" IN ('consulting', 'booked', 'in_treatment', 'dormant'));
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_custom_fields_object" CHECK (jsonb_typeof("customers"."custom_fields") = 'object');
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_custom_fields_size" CHECK (octet_length("customers"."custom_fields"::text) <= 16384);
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_not_merged_into_self" CHECK ("customers"."merged_into_id" <> "customers"."id");
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_merged_pair" CHECK (("customers"."merged_into_id" IS NULL) = ("customers"."merged_at" IS NULL));
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_version_positive" CHECK ("customers"."version" >= 1);
--> statement-breakpoint
REVOKE SELECT ON TABLE "customers" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_merged_into_fk" FOREIGN KEY ("tenant_id","merged_into_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
GRANT SELECT ON TABLE "customers" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "customers_recent_idx" ON "customers" USING btree ("tenant_id", "created_at" DESC, "id" DESC) WHERE "customers"."merged_into_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "customers_branch_recent_idx" ON "customers" USING btree ("tenant_id", "primary_branch_id", "created_at" DESC, "id" DESC) WHERE "customers"."merged_into_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "customers_name_idx" ON "customers" USING btree ("tenant_id", "name_fold" text_pattern_ops) WHERE "customers"."merged_into_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "customers_tier_idx" ON "customers" USING btree ("tenant_id", "tier") WHERE "customers"."merged_into_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "customers_stage_idx" ON "customers" USING btree ("tenant_id", "stage") WHERE "customers"."merged_into_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "customers_merged_into_idx" ON "customers" USING btree ("tenant_id", "merged_into_id") WHERE "customers"."merged_into_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "customer_identities" ADD COLUMN "phone_tail" text GENERATED ALWAYS AS (CASE WHEN "kind" = 'phone' THEN "right"("value", 4) END) STORED;
--> statement-breakpoint
CREATE INDEX "customer_identities_phone_tail_idx" ON "customer_identities" USING btree ("tenant_id", "phone_tail") WHERE "customer_identities"."phone_tail" IS NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("address", "birth_date", "custom_fields", "full_name", "gender", "merged_at", "merged_into_id", "stage", "tier", "version") ON TABLE "customers" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "merge_guard" BEFORE UPDATE OF "merged_into_id", "merged_at" ON "public"."customers" FOR EACH ROW EXECUTE FUNCTION "public"."customers_merge_guard"();
--> statement-breakpoint
GRANT UPDATE ("customer_id", "display_name", "updated_at") ON TABLE "customer_identities" TO spa_app;
--> statement-breakpoint
GRANT DELETE ON TABLE "customer_identities" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "customer_follows_merge" BEFORE UPDATE OF "customer_id" ON "public"."customer_identities" FOR EACH ROW EXECUTE FUNCTION "public"."customer_follows_merge"();
--> statement-breakpoint
CREATE TRIGGER "delete_guard" BEFORE DELETE ON "public"."customer_identities" FOR EACH ROW EXECUTE FUNCTION "public"."customer_identities_delete_guard"();
--> statement-breakpoint
GRANT UPDATE ("customer_id") ON TABLE "conversations" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "customer_follows_merge" BEFORE UPDATE OF "customer_id" ON "public"."conversations" FOR EACH ROW EXECUTE FUNCTION "public"."customer_follows_merge"();
--> statement-breakpoint
CREATE TABLE "customer_merges" (
 "id" uuid PRIMARY KEY NOT NULL,
 "tenant_id" uuid NOT NULL,
 "kept_customer_id" uuid NOT NULL,
 "merged_customer_id" uuid NOT NULL,
 "actor_user_id" uuid NOT NULL,
 "moved" jsonb NOT NULL,
 "created_at" timestamp with time zone DEFAULT now() NOT NULL,
 CONSTRAINT "customer_merges_tenant_id_id_key" UNIQUE("tenant_id","id"),
 CONSTRAINT "customer_merges_merged_once" UNIQUE("tenant_id","merged_customer_id"),
 CONSTRAINT "customer_merges_distinct" CHECK ("kept_customer_id" <> "merged_customer_id"),
 CONSTRAINT "customer_merges_moved_object" CHECK (jsonb_typeof("moved") = 'object'),
 CONSTRAINT "customer_merges_kept_fk" FOREIGN KEY ("tenant_id","kept_customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
 CONSTRAINT "customer_merges_merged_fk" FOREIGN KEY ("tenant_id","merged_customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
 CONSTRAINT "customer_merges_actor_fk" FOREIGN KEY ("tenant_id","actor_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "customer_merges" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "customer_merges_kept_recent_idx" ON "customer_merges" USING btree ("tenant_id", "kept_customer_id", "created_at" DESC);
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_merges" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_merges" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_merges" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_merges" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("actor_user_id", "id", "kept_customer_id", "merged_customer_id", "moved", "tenant_id") ON TABLE "customer_merges" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."customer_merges" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_merges" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
