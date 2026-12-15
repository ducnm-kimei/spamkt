-- S15-02a (ADR 0003 M1/M2; erd.md §2.5 / §8 / §19; CLAUDE.md invariants 1 and 5).
-- Hand-written, no snapshot (as 0089): the n-n join of Zalo accounts to branches, under forced
-- tenant RLS. M1: an account may serve several branches; each branch has at most one default
-- account (partial unique index), and only an active account can be a default (default_guard).
-- M2: one Zalo session per account stays as it is: the gateway list, platform health, the account's
-- own branch_id, plan quotas and the subscription counters are not touched; links do not count
-- toward branch_quota / used_branches.
-- Backfill: every existing account is linked to its channel_accounts.branch_id; the earliest active
-- account of a branch (created_at, id) becomes its default when the branch has none. FORCE RLS
-- applies to spa_migrator, so tenants are enumerated outside RLS tables (tenant_domains, the
-- platform_channel_health account tenants and the fixed demo fixture id), app.tenant_id is set per
-- tenant and the caller's value is restored. ON CONFLICT DO NOTHING plus "only where no default"
-- makes the block replayable (the SQL test replays it from this file).
-- Triggers (all SECURITY INVOKER, fixed search_path, no EXECUTE grant): channel_accounts AFTER
-- INSERT links the creating branch (default when the branch has none and the account is active);
-- channel_accounts AFTER UPDATE OF lifecycle active -> removed clears that account's default flags
-- and keeps every link row; the links' own BEFORE guard refuses a default on a non-active account
-- (23514 CHANNEL_DEFAULT_NOT_ACTIVE). They run with the writer's rights: spa_app holds the grants.
-- Safe in one transaction: a new table, small indexes and new functions; no enum value, no
-- CONCURRENTLY, no existing function replaced.
-- Rollback (spa_migrator, one transaction):
-- DROP TRIGGER branch_link ON channel_accounts; DROP TRIGGER unset_default ON channel_accounts;
-- DROP TABLE channel_account_branches;
-- DROP FUNCTION public.channel_account_branches_link(); DROP FUNCTION public.channel_account_branches_unset_default();
-- DROP FUNCTION public.channel_account_branches_default_guard();
CREATE TABLE "channel_account_branches" (
	"tenant_id" uuid NOT NULL,
	"channel_account_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_account_branches_pkey" PRIMARY KEY ("tenant_id", "channel_account_id", "branch_id"),
	CONSTRAINT "channel_account_branches_account_fk" FOREIGN KEY ("tenant_id", "channel_account_id") REFERENCES "public"."channel_accounts" ("tenant_id", "id"),
	CONSTRAINT "channel_account_branches_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id"),
	CONSTRAINT "channel_account_branches_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "channel_account_branches_default_key" ON "channel_account_branches" USING btree ("tenant_id", "branch_id") WHERE "is_default";
--> statement-breakpoint
CREATE INDEX "channel_account_branches_branch_idx" ON "channel_account_branches" USING btree ("tenant_id", "branch_id");
--> statement-breakpoint
ALTER TABLE "channel_account_branches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "channel_account_branches" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "channel_account_branches" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_account_branches" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "channel_account_branches" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("is_default", "updated_at") ON TABLE "channel_account_branches" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."channel_account_branches" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE FUNCTION public.channel_account_branches_default_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM public.channel_accounts AS a
		WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.channel_account_id AND a.lifecycle = 'active') THEN
		RAISE EXCEPTION 'CHANNEL_DEFAULT_NOT_ACTIVE' USING ERRCODE = '23514';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.channel_account_branches_default_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "default_guard" BEFORE INSERT OR UPDATE OF "is_default" ON "public"."channel_account_branches"
	FOR EACH ROW WHEN (NEW.is_default) EXECUTE FUNCTION public.channel_account_branches_default_guard();
--> statement-breakpoint
DO $backfill$
DECLARE
	prev text := pg_catalog.current_setting('app.tenant_id', true);
	t uuid;
BEGIN
	FOR t IN SELECT d.tenant_id FROM public.tenant_domains AS d
		UNION SELECT h.account_tenant_id FROM public.platform_channel_health AS h
		UNION SELECT '0199f000-0000-7000-8000-00000000d001'::uuid
		ORDER BY 1 LOOP
		PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
		INSERT INTO public.channel_account_branches (tenant_id, channel_account_id, branch_id)
			SELECT a.tenant_id, a.id, a.branch_id FROM public.channel_accounts AS a WHERE a.tenant_id = t
			ON CONFLICT (tenant_id, channel_account_id, branch_id) DO NOTHING;
		UPDATE public.channel_account_branches AS l SET is_default = true, updated_at = pg_catalog.now()
			FROM (SELECT DISTINCT ON (a.branch_id) a.tenant_id, a.id, a.branch_id
				FROM public.channel_accounts AS a
				WHERE a.tenant_id = t AND a.lifecycle = 'active'
				ORDER BY a.branch_id, a.created_at, a.id) AS f
			WHERE l.tenant_id = f.tenant_id AND l.channel_account_id = f.id AND l.branch_id = f.branch_id
				AND NOT EXISTS (SELECT 1 FROM public.channel_account_branches AS d
					WHERE d.tenant_id = f.tenant_id AND d.branch_id = f.branch_id AND d.is_default);
	END LOOP;
	PERFORM pg_catalog.set_config('app.tenant_id', COALESCE(prev, ''), true);
END
$backfill$;
--> statement-breakpoint
CREATE FUNCTION public.channel_account_branches_link()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	INSERT INTO public.channel_account_branches (tenant_id, channel_account_id, branch_id, is_default, created_by)
		VALUES (NEW.tenant_id, NEW.id, NEW.branch_id,
			NEW.lifecycle = 'active' AND NOT EXISTS (SELECT 1 FROM public.channel_account_branches AS d
				WHERE d.tenant_id = NEW.tenant_id AND d.branch_id = NEW.branch_id AND d.is_default),
			NEW.created_by);
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.channel_account_branches_link() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "branch_link" AFTER INSERT ON "public"."channel_accounts"
	FOR EACH ROW EXECUTE FUNCTION public.channel_account_branches_link();
--> statement-breakpoint
CREATE FUNCTION public.channel_account_branches_unset_default()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	UPDATE public.channel_account_branches AS l SET is_default = false, updated_at = pg_catalog.now()
		WHERE l.tenant_id = NEW.tenant_id AND l.channel_account_id = NEW.id AND l.is_default;
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.channel_account_branches_unset_default() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "unset_default" AFTER UPDATE OF "lifecycle" ON "public"."channel_accounts"
	FOR EACH ROW WHEN (OLD.lifecycle = 'active' AND NEW.lifecycle = 'removed')
	EXECUTE FUNCTION public.channel_account_branches_unset_default();
