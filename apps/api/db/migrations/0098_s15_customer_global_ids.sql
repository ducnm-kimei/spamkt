-- S15-14a (ADR 0003 M13/M15; CLAUDE.md invariants 1, 8): storage for merging customers by Zalo globalId.
-- customer_global_ids: (tenant_id, global_id) is the lock that stops two customers being created for one
-- globalId; customer_id only follows a merge (customer_follows_merge, as customer_identities in 0044).
-- customers.provisional marks a profile created before its globalId resolved; customer_merges gains
-- actor_kind so the system can record a merge (actor_user_id is NULL exactly when actor_kind = 'system').
-- Hand-written, no snapshot (as 0096). Safe with all pending migrations in one transaction: a new table,
-- new columns with constant defaults, new CHECKs that every existing row passes (actor_kind defaults to
-- 'user' and actor_user_id was NOT NULL), no enum changes. The only data change is a small UPDATE on
-- zalo_profile_lookups (S15-09 stored no globalId): 'done' lookups become 'failed' so the next inbound
-- message resets them to 'pending' and fetches the globalId again (message-ingest.ts).
-- Rollback (spa_migrator, one transaction; customer_merges rows with actor_kind = 'system' must be gone first):
-- DROP TABLE customer_global_ids; ALTER TABLE customers DROP COLUMN provisional;
-- ALTER TABLE customer_merges DROP CONSTRAINT customer_merges_actor_kind_pair,
--   DROP CONSTRAINT customer_merges_actor_kind, DROP COLUMN actor_kind, ALTER COLUMN actor_user_id SET NOT NULL;
-- (the lookup backfill needs no rollback: 'failed' lookups are retried.)
CREATE TABLE "customer_global_ids" (
	"tenant_id" uuid NOT NULL,
	"global_id" text NOT NULL,
	"customer_id" uuid NOT NULL,
	"source_channel_account_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_global_ids_pkey" PRIMARY KEY ("tenant_id", "global_id"),
	CONSTRAINT "customer_global_ids_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id"),
	CONSTRAINT "customer_global_ids_account_fk" FOREIGN KEY ("tenant_id", "source_channel_account_id") REFERENCES "public"."channel_accounts" ("tenant_id", "id"),
	CONSTRAINT "customer_global_ids_value" CHECK ("global_id" ~ '^[A-Za-z0-9_-]{1,128}$')
);
--> statement-breakpoint
CREATE INDEX "customer_global_ids_customer_idx" ON "customer_global_ids" USING btree ("tenant_id", "customer_id");
--> statement-breakpoint
CREATE INDEX "customer_global_ids_account_idx" ON "customer_global_ids" USING btree ("tenant_id", "source_channel_account_id");
--> statement-breakpoint
ALTER TABLE "customer_global_ids" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_global_ids" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_global_ids" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_global_ids" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "customer_global_ids" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("customer_id", "updated_at") ON TABLE "customer_global_ids" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "customer_follows_merge" BEFORE UPDATE OF "customer_id" ON "public"."customer_global_ids" FOR EACH ROW EXECUTE FUNCTION "public"."customer_follows_merge"();
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "provisional" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("provisional") ON TABLE "customers" TO spa_app;
--> statement-breakpoint
ALTER TABLE "customer_merges" ADD COLUMN "actor_kind" text DEFAULT 'user' NOT NULL;
--> statement-breakpoint
ALTER TABLE "customer_merges" ALTER COLUMN "actor_user_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "customer_merges" ADD CONSTRAINT "customer_merges_actor_kind" CHECK ("actor_kind" IN ('user', 'system'));
--> statement-breakpoint
ALTER TABLE "customer_merges" ADD CONSTRAINT "customer_merges_actor_kind_pair" CHECK (("actor_kind" = 'system') = ("actor_user_id" IS NULL));
--> statement-breakpoint
GRANT INSERT ("actor_kind") ON TABLE "customer_merges" TO spa_app;
--> statement-breakpoint
-- spa_migrator is NOBYPASSRLS and the table has FORCE RLS, so the backfill sets app.tenant_id per tenant
-- (tenant list as 0041: tenant_domains and platform_channel_health have no tenant RLS).
DO $$
DECLARE t uuid;
BEGIN
 IF COALESCE(pg_catalog.current_setting('app.tenant_id', true), '') <> '' THEN
  RAISE EXCEPTION '0098 backfill must run without a tenant context' USING ERRCODE = '42501';
 END IF;
 FOR t IN SELECT d.tenant_id FROM public.tenant_domains d
          UNION SELECT h.account_tenant_id FROM public.platform_channel_health h ORDER BY 1 LOOP
  PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
  UPDATE public.zalo_profile_lookups l
     SET status = 'failed', last_error = 'global_id_backfill', updated_at = pg_catalog.now()
   WHERE l.tenant_id = t AND l.status = 'done';
 END LOOP;
 PERFORM pg_catalog.set_config('app.tenant_id', '', true);
END $$;
