-- S15-08a (ADR 0003 M3/M11; erd.md §2.5 / §16 / §19 "FK đổi"; CLAUDE.md invariants 1 and 6).
-- Hand-written, no snapshot (as 0092): a campaign sends through a set of Zalo accounts.
-- campaign_channel_accounts holds the set under forced tenant RLS; campaigns.channel_account_id
-- stays the primary account and is always in the set (AFTER INSERT trigger link_primary_account,
-- so every existing creation path keeps a valid set without code changes). The set is immutable
-- after creation like campaigns.channel_account_id: spa_app has SELECT and INSERT only.
-- FK changes: campaigns_channel_account_fk drops branch_id (the primary account may serve the
-- campaign's branch through channel_account_branches, not only its creating branch);
-- campaign_recipients_campaign_fk becomes (tenant_id, campaign_id) -> campaigns (tenant_id, id) and
-- the new campaign_recipients_campaign_account_fk pins a recipient's account to its campaign's set.
-- campaigns_tenant_id_id_channel_account_id_key is kept (harmless, no longer referenced).
-- No API behaviour change; every send still goes through the per-account queue (invariant 6).
-- Backfill: every existing campaign gets its primary account in the set, before the recipient FK
-- is validated. FORCE RLS applies to spa_migrator and no RLS-free table lists every tenant
-- (tenant_domains / platform_channel_health miss tenants without a route or a health row), so the
-- tenants are enumerated from campaigns itself: inside the block a temporary policy
-- "s15_08a_backfill_enumerate" (FOR SELECT TO spa_migrator USING (true)) is created on campaigns,
-- SELECT DISTINCT tenant_id is read, and the policy is dropped before the block ends (same
-- transaction, net catalog unchanged; an error rolls it back with the rest). app.tenant_id is set
-- to the nil uuid while reading (tenant_isolation casts it), then per tenant for the inserts, which
-- stay under the forced WITH CHECK of campaign_channel_accounts; the caller's value is restored.
-- ON CONFLICT DO NOTHING makes the block replayable (the SQL test replays it from this file).
-- FK swaps: as in 0094, spa_migrator's SELECT on the referencing table is revoked around ADD
-- CONSTRAINT so the owner skips the bulk FK check that would evaluate the forced tenant policy
-- without app.tenant_id; the per-row trigger check still validates every row. SELECT is granted
-- back in the same transaction, so the net ACL is unchanged.
-- Safe in one transaction: a new table, a small index, a new INVOKER trigger function, FK swaps on
-- campaigns / campaign_recipients (short ACCESS EXCLUSIVE locks); no enum value, no CONCURRENTLY,
-- no existing function replaced.
-- Replay: not re-runnable as a whole by design (the drizzle journal applies it once); DROP
-- CONSTRAINT has no IF EXISTS. The backfill block alone is replayable.
-- Rollback (spa_migrator, one transaction):
-- ALTER TABLE campaign_recipients DROP CONSTRAINT campaign_recipients_campaign_account_fk;
-- ALTER TABLE campaign_recipients DROP CONSTRAINT campaign_recipients_campaign_fk;
-- ALTER TABLE campaign_recipients ADD CONSTRAINT campaign_recipients_campaign_fk FOREIGN KEY (tenant_id, campaign_id, channel_account_id) REFERENCES campaigns (tenant_id, id, channel_account_id) NOT VALID;
-- ALTER TABLE campaigns DROP CONSTRAINT campaigns_channel_account_fk;
-- ALTER TABLE campaigns ADD CONSTRAINT campaigns_channel_account_fk FOREIGN KEY (tenant_id, channel_account_id, branch_id) REFERENCES channel_accounts (tenant_id, id, branch_id) ON DELETE restrict NOT VALID;
-- DROP TRIGGER link_primary_account ON campaigns; DROP FUNCTION public.campaigns_link_primary_account();
-- DROP TABLE campaign_channel_accounts;
-- (NOT VALID once recipients on a secondary account or campaigns on a shared account exist.)
CREATE TABLE "campaign_channel_accounts" (
	"tenant_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"channel_account_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_channel_accounts_pkey" PRIMARY KEY ("tenant_id", "campaign_id", "channel_account_id"),
	CONSTRAINT "campaign_channel_accounts_campaign_fk" FOREIGN KEY ("tenant_id", "campaign_id") REFERENCES "public"."campaigns" ("tenant_id", "id"),
	CONSTRAINT "campaign_channel_accounts_account_fk" FOREIGN KEY ("tenant_id", "channel_account_id") REFERENCES "public"."channel_accounts" ("tenant_id", "id")
);
--> statement-breakpoint
CREATE INDEX "campaign_channel_accounts_account_idx" ON "campaign_channel_accounts" USING btree ("tenant_id", "channel_account_id");
--> statement-breakpoint
ALTER TABLE "campaign_channel_accounts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "campaign_channel_accounts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "campaign_channel_accounts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "campaign_channel_accounts" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "campaign_channel_accounts" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."campaign_channel_accounts" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE FUNCTION public.campaigns_link_primary_account()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	INSERT INTO public.campaign_channel_accounts (tenant_id, campaign_id, channel_account_id)
		VALUES (NEW.tenant_id, NEW.id, NEW.channel_account_id)
		ON CONFLICT (tenant_id, campaign_id, channel_account_id) DO NOTHING;
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.campaigns_link_primary_account() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "link_primary_account" AFTER INSERT ON "public"."campaigns"
	FOR EACH ROW EXECUTE FUNCTION public.campaigns_link_primary_account();
--> statement-breakpoint
DO $backfill$
DECLARE
	prev text := pg_catalog.current_setting('app.tenant_id', true);
	t uuid;
	tenant_ids uuid[];
BEGIN
	-- Every tenant holding a campaign, read under a temporary owner-only SELECT policy.
	CREATE POLICY "s15_08a_backfill_enumerate" ON public.campaigns AS PERMISSIVE FOR SELECT TO spa_migrator USING (true);
	PERFORM pg_catalog.set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true);
	SELECT COALESCE(array_agg(DISTINCT c.tenant_id ORDER BY c.tenant_id), '{}') INTO tenant_ids FROM public.campaigns AS c;
	DROP POLICY "s15_08a_backfill_enumerate" ON public.campaigns;
	FOREACH t IN ARRAY tenant_ids LOOP
		PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
		INSERT INTO public.campaign_channel_accounts (tenant_id, campaign_id, channel_account_id)
			SELECT c.tenant_id, c.id, c.channel_account_id FROM public.campaigns AS c WHERE c.tenant_id = t
			ON CONFLICT (tenant_id, campaign_id, channel_account_id) DO NOTHING;
	END LOOP;
	PERFORM pg_catalog.set_config('app.tenant_id', COALESCE(prev, ''), true);
END
$backfill$;
--> statement-breakpoint
ALTER TABLE "campaigns" DROP CONSTRAINT "campaigns_channel_account_fk";
--> statement-breakpoint
-- As in 0094: without SELECT the owner skips the bulk FK check that would evaluate the forced
-- tenant policy without app.tenant_id; restored in the same transaction.
REVOKE SELECT ON TABLE "campaigns" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_channel_account_fk" FOREIGN KEY ("tenant_id","channel_account_id") REFERENCES "public"."channel_accounts"("tenant_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
GRANT SELECT ON TABLE "campaigns" TO spa_migrator;
--> statement-breakpoint
ALTER TABLE "campaign_recipients" DROP CONSTRAINT "campaign_recipients_campaign_fk";
--> statement-breakpoint
-- Same as above for both recipient FKs; the set is already backfilled.
REVOKE SELECT ON TABLE "campaign_recipients" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_campaign_fk" FOREIGN KEY ("tenant_id","campaign_id") REFERENCES "public"."campaigns"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_campaign_account_fk" FOREIGN KEY ("tenant_id","campaign_id","channel_account_id") REFERENCES "public"."campaign_channel_accounts"("tenant_id","campaign_id","channel_account_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
GRANT SELECT ON TABLE "campaign_recipients" TO spa_migrator;
