-- S15-15a (CLAUDE.md invariants 1, 5, 7): per-account Zalo friend/group storage and zalo_sync source.
-- Hand-written, no snapshot (as 0098). Gateway writes sync columns; API owns customer/exclusion links.
-- Safe in one transaction: new table and trigger function, CHECK replaced with a superset, no enum, no data change.
-- Drizzle journals this once; a failure rolls back the whole batch of pending migrations.
-- Rollback (spa_migrator, with tenant context for each tenant containing zalo_sync customers):
-- UPDATE customers SET source = 'zalo' WHERE source = 'zalo_sync';
-- ALTER TABLE customers DROP CONSTRAINT customers_source;
-- ALTER TABLE customers ADD CONSTRAINT customers_source CHECK (source IN ('zalo','manual','booking','import'));
-- DROP TABLE channel_contacts;
-- DROP FUNCTION channel_contacts_customer_link();
CREATE TABLE "channel_contacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"channel_account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"external_id" text NOT NULL,
	"display_name" text,
	"global_id" text,
	"is_friend" boolean,
	"member_count" integer,
	"last_synced_at" timestamp with time zone NOT NULL,
	"gone_at" timestamp with time zone,
	"history_pulled_at" timestamp with time zone,
	"excluded_at" timestamp with time zone,
	"excluded_by_user_id" uuid,
	"customer_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_contacts_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "channel_contacts_account_key" UNIQUE ("tenant_id", "channel_account_id", "kind", "external_id"),
	CONSTRAINT "channel_contacts_account_fk" FOREIGN KEY ("tenant_id", "channel_account_id") REFERENCES "public"."channel_accounts" ("tenant_id", "id"),
	CONSTRAINT "channel_contacts_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id"),
	CONSTRAINT "channel_contacts_excluded_by_fk" FOREIGN KEY ("tenant_id", "excluded_by_user_id") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "channel_contacts_kind" CHECK ("kind" IN ('user', 'group')),
	CONSTRAINT "channel_contacts_external_id" CHECK ("external_id" ~ '^[0-9A-Za-z_-]{1,64}$'),
	CONSTRAINT "channel_contacts_display_name" CHECK (char_length("display_name") <= 2000),
	CONSTRAINT "channel_contacts_global_id" CHECK ("global_id" ~ '^[A-Za-z0-9_-]{1,128}$'),
	CONSTRAINT "channel_contacts_member_count" CHECK ("member_count" >= 0),
	CONSTRAINT "channel_contacts_kind_shape" CHECK (("kind" = 'user' AND "member_count" IS NULL AND "history_pulled_at" IS NULL AND "is_friend" IS NOT NULL) OR ("kind" = 'group' AND "global_id" IS NULL AND "is_friend" IS NULL AND "customer_id" IS NULL)),
	CONSTRAINT "channel_contacts_exclusion_pair" CHECK (("excluded_at" IS NULL) = ("excluded_by_user_id" IS NULL))
);
--> statement-breakpoint
CREATE INDEX "channel_contacts_customer_idx" ON "channel_contacts" USING btree ("tenant_id", "customer_id") WHERE "customer_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "channel_contacts_pending_idx" ON "channel_contacts" USING btree ("tenant_id", "channel_account_id", "kind") WHERE "customer_id" IS NULL AND "excluded_at" IS NULL AND "gone_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "channel_contacts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "channel_contacts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "channel_contacts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Gateway inserts unlinked rows; the API links them once to a live customer, then only follows merges.
CREATE FUNCTION "public"."channel_contacts_customer_link"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE target uuid;
BEGIN
 IF NEW.customer_id IS NOT DISTINCT FROM OLD.customer_id THEN RETURN NEW; END IF;
 IF NEW.customer_id IS NULL THEN RAISE EXCEPTION 'channel_contacts.customer_id may not be cleared' USING ERRCODE = '23514'; END IF;
 IF OLD.customer_id IS NULL THEN
  -- FOR SHARE blocks a concurrent applyMerge (which locks customers FOR UPDATE before child rows) from merging
  -- this customer between the check and commit; lock order customers -> child rows matches erd.md §7.
  PERFORM 1 FROM "public"."customers" c WHERE c.tenant_id = OLD.tenant_id AND c.id = NEW.customer_id AND c.merged_into_id IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'channel_contacts.customer_id may only link a live customer' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
 END IF;
 SELECT c.merged_into_id INTO target FROM "public"."customers" c WHERE c.tenant_id = OLD.tenant_id AND c.id = OLD.customer_id;
 IF target IS NULL OR target IS DISTINCT FROM NEW.customer_id THEN
  RAISE EXCEPTION 'channel_contacts.customer_id may only move to the merge target' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."channel_contacts_customer_link"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "channel_contacts_customer_link" BEFORE UPDATE OF "customer_id" ON "public"."channel_contacts" FOR EACH ROW EXECUTE FUNCTION "public"."channel_contacts_customer_link"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."channel_contacts" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_contacts" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "channel_contacts" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("customer_id", "excluded_at", "excluded_by_user_id", "updated_at") ON TABLE "channel_contacts" TO spa_app;
--> statement-breakpoint
GRANT SELECT ("tenant_id", "id", "channel_account_id", "kind", "external_id", "global_id", "is_friend", "last_synced_at", "gone_at", "history_pulled_at", "excluded_at") ON TABLE "channel_contacts" TO spa_gateway;
--> statement-breakpoint
GRANT INSERT ("tenant_id", "id", "channel_account_id", "kind", "external_id", "display_name", "global_id", "is_friend", "member_count", "last_synced_at") ON TABLE "channel_contacts" TO spa_gateway;
--> statement-breakpoint
GRANT UPDATE ("display_name", "global_id", "is_friend", "member_count", "last_synced_at", "gone_at", "history_pulled_at", "updated_at") ON TABLE "channel_contacts" TO spa_gateway;
--> statement-breakpoint
ALTER TABLE "customers" DROP CONSTRAINT "customers_source";
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_source" CHECK ("source" IN ('zalo', 'manual', 'booking', 'import', 'zalo_sync'));
