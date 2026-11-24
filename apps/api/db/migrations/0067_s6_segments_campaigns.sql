-- S6-03a; erd.md sections 2.3 and 16 (segments, campaigns, campaigns.status state machine). Hand-written, no snapshot.
-- segments: saved customer filters (zod-versioned JSON, ids/codes only); active names unique per branch,
-- and NULLS NOT DISTINCT so two spa-wide segments cannot share a name either.
-- campaigns: S6 broadcast only; the sending account belongs to the campaign branch (composite FK),
-- branch_id, channel_account_id, kind and created_by are immutable (no UPDATE grant; trigger also stops the owner).
-- Only spa_app has access, under forced tenant RLS; no grant to spa_platform, spa_gateway or spa_relay; no DELETE.
-- New empty tables, foreign keys declared inside CREATE TABLE: safe in one transaction after 0066.
-- Rollback before any dependent migrations:
-- BEGIN; DROP TABLE campaigns; DROP TABLE segments; DROP FUNCTION campaigns_refuse_identity_change(); COMMIT;
CREATE TABLE "segments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid,
	"name" text NOT NULL,
	"filter" jsonb NOT NULL,
	"filter_version" smallint NOT NULL,
	"status" text NOT NULL DEFAULT 'active',
	"archived_at" timestamptz,
	"created_by" uuid NOT NULL,
	"version" integer NOT NULL DEFAULT 1,
	"created_at" timestamptz NOT NULL DEFAULT now(),
	"updated_at" timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT "segments_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "segments_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "segments_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "segments_name" CHECK (char_length("name") BETWEEN 1 AND 120),
	CONSTRAINT "segments_filter" CHECK (jsonb_typeof("filter") = 'object' AND octet_length("filter"::text) <= 8192),
	CONSTRAINT "segments_filter_version" CHECK ("filter_version" >= 1),
	CONSTRAINT "segments_status" CHECK ("status" IN ('active', 'archived')),
	CONSTRAINT "segments_archived" CHECK (("status" = 'archived') = ("archived_at" IS NOT NULL)),
	CONSTRAINT "segments_version" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "segments_active_name_key" ON "segments" USING btree ("tenant_id", "branch_id", "name") NULLS NOT DISTINCT WHERE "status" = 'active';
--> statement-breakpoint
CREATE INDEX "segments_branch_status_idx" ON "segments" USING btree ("tenant_id", "branch_id", "status");
--> statement-breakpoint
CREATE INDEX "segments_created_by_idx" ON "segments" USING btree ("tenant_id", "created_by");
--> statement-breakpoint
ALTER TABLE "segments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "segments" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "segments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "segments" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "segments" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("name", "filter", "filter_version", "status", "archived_at", "version", "updated_at") ON TABLE "segments" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."segments" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "campaigns" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"channel_account_id" uuid NOT NULL,
	"kind" text NOT NULL DEFAULT 'broadcast',
	"name" text NOT NULL,
	"status" text NOT NULL DEFAULT 'draft',
	"segment_id" uuid NOT NULL,
	"template" text NOT NULL,
	"filter_snapshot" jsonb,
	"filter_version" smallint,
	"rules_snapshot" jsonb,
	"starts_at" timestamptz,
	"created_by" uuid NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamptz,
	"rejection_reason" text,
	"paused_by" uuid,
	"pause_reason" text,
	"paused_at" timestamptz,
	"edited_since_approval" boolean NOT NULL DEFAULT false,
	"completed_at" timestamptz,
	"cancelled_at" timestamptz,
	"version" integer NOT NULL DEFAULT 1,
	"created_at" timestamptz NOT NULL DEFAULT now(),
	"updated_at" timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT "campaigns_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "campaigns_tenant_id_id_branch_id_key" UNIQUE ("tenant_id", "id", "branch_id"),
	CONSTRAINT "campaigns_tenant_id_id_channel_account_id_key" UNIQUE ("tenant_id", "id", "channel_account_id"),
	CONSTRAINT "campaigns_channel_account_fk" FOREIGN KEY ("tenant_id", "channel_account_id", "branch_id") REFERENCES "public"."channel_accounts" ("tenant_id", "id", "branch_id") ON DELETE restrict,
	CONSTRAINT "campaigns_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "campaigns_segment_fk" FOREIGN KEY ("tenant_id", "segment_id") REFERENCES "public"."segments" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "campaigns_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "campaigns_approved_by_fk" FOREIGN KEY ("tenant_id", "approved_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "campaigns_paused_by_fk" FOREIGN KEY ("tenant_id", "paused_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "campaigns_kind" CHECK ("kind" = 'broadcast'),
	CONSTRAINT "campaigns_status" CHECK ("status" IN ('draft', 'pending_approval', 'scheduled', 'running', 'paused', 'auto_paused', 'completed', 'cancelled', 'rejected')),
	CONSTRAINT "campaigns_name" CHECK (char_length("name") BETWEEN 1 AND 120),
	CONSTRAINT "campaigns_template" CHECK (char_length("template") BETWEEN 1 AND 1000),
	CONSTRAINT "campaigns_filter_snapshot" CHECK (jsonb_typeof("filter_snapshot") = 'object' AND octet_length("filter_snapshot"::text) <= 8192),
	CONSTRAINT "campaigns_filter_version" CHECK ("filter_version" >= 1),
	CONSTRAINT "campaigns_filter_pair" CHECK (("filter_snapshot" IS NULL) = ("filter_version" IS NULL)),
	CONSTRAINT "campaigns_rules_snapshot" CHECK (jsonb_typeof("rules_snapshot") = 'object'),
	CONSTRAINT "campaigns_starts_at" CHECK ("starts_at" IS NOT NULL OR "status" IN ('draft', 'cancelled')),
	CONSTRAINT "campaigns_approved_pair" CHECK (("approved_by" IS NULL) = ("approved_at" IS NULL)),
	CONSTRAINT "campaigns_approved" CHECK ("status" NOT IN ('scheduled', 'running', 'paused', 'auto_paused', 'completed') OR ("filter_snapshot" IS NOT NULL AND "rules_snapshot" IS NOT NULL AND "approved_at" IS NOT NULL)),
	CONSTRAINT "campaigns_rejection_reason" CHECK (char_length("rejection_reason") <= 500),
	CONSTRAINT "campaigns_rejected_reason" CHECK ("status" <> 'rejected' OR "rejection_reason" IS NOT NULL),
	CONSTRAINT "campaigns_pause_reason" CHECK ("pause_reason" IN ('manual', 'error_rate', 'channel_down', 'tenant_suspended')),
	CONSTRAINT "campaigns_paused_status" CHECK (("status" IN ('paused', 'auto_paused')) = ("pause_reason" IS NOT NULL)),
	CONSTRAINT "campaigns_paused_manual" CHECK ("status" <> 'paused' OR "pause_reason" = 'manual'),
	CONSTRAINT "campaigns_auto_paused_reason" CHECK ("status" <> 'auto_paused' OR "pause_reason" <> 'manual'),
	CONSTRAINT "campaigns_paused_at" CHECK (("pause_reason" IS NULL) = ("paused_at" IS NULL)),
	CONSTRAINT "campaigns_completed_at" CHECK (("status" = 'completed') = ("completed_at" IS NOT NULL)),
	CONSTRAINT "campaigns_cancelled_at" CHECK (("status" = 'cancelled') = ("cancelled_at" IS NOT NULL)),
	CONSTRAINT "campaigns_version" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE INDEX "campaigns_branch_status_idx" ON "campaigns" USING btree ("tenant_id", "branch_id", "status");
--> statement-breakpoint
CREATE INDEX "campaigns_status_starts_at_idx" ON "campaigns" USING btree ("tenant_id", "status", "starts_at");
--> statement-breakpoint
CREATE INDEX "campaigns_segment_idx" ON "campaigns" USING btree ("tenant_id", "segment_id");
--> statement-breakpoint
CREATE INDEX "campaigns_created_by_idx" ON "campaigns" USING btree ("tenant_id", "created_by");
--> statement-breakpoint
CREATE INDEX "campaigns_channel_account_status_idx" ON "campaigns" USING btree ("tenant_id", "channel_account_id", "status");
--> statement-breakpoint
ALTER TABLE "campaigns" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "campaigns" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "campaigns" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "campaigns" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "campaigns" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("name", "status", "segment_id", "template", "filter_snapshot", "filter_version", "rules_snapshot", "starts_at", "approved_by", "approved_at", "rejection_reason", "paused_by", "pause_reason", "paused_at", "edited_since_approval", "completed_at", "cancelled_at", "version", "updated_at") ON TABLE "campaigns" TO spa_app;
--> statement-breakpoint
CREATE FUNCTION "public"."campaigns_refuse_identity_change"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 IF NEW.branch_id IS DISTINCT FROM OLD.branch_id
    OR NEW.channel_account_id IS DISTINCT FROM OLD.channel_account_id
    OR NEW.kind IS DISTINCT FROM OLD.kind
    OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
  RAISE EXCEPTION 'the branch, sending account, kind and creator of a campaign cannot change' USING ERRCODE = '42501';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."campaigns_refuse_identity_change"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "identity_final" BEFORE UPDATE ON "public"."campaigns"
 FOR EACH ROW EXECUTE FUNCTION "public"."campaigns_refuse_identity_change"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."campaigns" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
