-- S7-03a; erd.md sections 2.3 and 16: continuous campaign configuration and enrollment state.
-- Generated Drizzle delta from the coordinator's exact 81-table baseline; journal-only, no snapshot.
-- Manual safety: inline the three generated FKs, FORCE RLS, exact grants and no_truncate below.
-- Transactional safety: all statements run with the pending migrations in one transaction;
-- no enum changes, concurrent indexes, data UPDATE or backfill. Existing broadcasts remain valid.
-- Locks: campaign ALTERs take ACCESS EXCLUSIVE while columns/checks change and checks validate;
-- FKs take SHARE ROW EXCLUSIVE on campaigns/customers/appointments. Locks last until commit.
-- Indexes are on the new empty table only. Inline FKs avoid validation joins against
-- FORCE RLS parents (0067).
-- Rollback preconditions: enrollments are empty, no continuous campaign/new-column data exists,
-- and no downstream migration, recipient FK or running worker depends on this schema.
-- Reverse in one transaction: drop campaign_enrollments; revoke the five new campaign UPDATE
-- column grants; drop campaigns_kind_config/trigger/trigger_segment/steps/ends_at checks;
-- restore campaigns_kind and campaigns_approved from 0067 (broadcast only; all snapshots required),
-- restore segment_id/template NOT NULL, then drop trigger/steps/ends_at/segment_baseline_at/last_tick_at.
CREATE TABLE "campaign_enrollments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"source_key" text NOT NULL,
	"trigger_type" text NOT NULL,
	"appointment_id" uuid,
	"anchor_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"stop_reason" text,
	"current_step" smallint DEFAULT 1 NOT NULL,
	"ended_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_enrollments_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "campaign_enrollments_tenant_id_id_campaign_id_key" UNIQUE("tenant_id","id","campaign_id"),
	CONSTRAINT "campaign_enrollments_source_key" UNIQUE("tenant_id","campaign_id","source_key","customer_id"),
	CONSTRAINT "campaign_enrollments_campaign_fk" FOREIGN KEY ("tenant_id","campaign_id") REFERENCES "public"."campaigns"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "campaign_enrollments_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "campaign_enrollments_appointment_fk" FOREIGN KEY ("tenant_id","appointment_id") REFERENCES "public"."appointments"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "campaign_enrollments_source" CHECK ("campaign_enrollments"."source_key" ~ '^(customer|birthday:[0-9]{4})$'),
	CONSTRAINT "campaign_enrollments_trigger_type" CHECK ("campaign_enrollments"."trigger_type" IN ('appointment_completed', 'birthday', 'new_customer', 'segment_entry', 'reactivation')),
	CONSTRAINT "campaign_enrollments_appointment_pair" CHECK (("campaign_enrollments"."trigger_type" = 'appointment_completed') = ("campaign_enrollments"."appointment_id" IS NOT NULL)),
	CONSTRAINT "campaign_enrollments_status" CHECK ("campaign_enrollments"."status" IN ('active', 'completed', 'stopped', 'excluded')),
	CONSTRAINT "campaign_enrollments_stop_reason" CHECK ("campaign_enrollments"."stop_reason" IN ('opted_out', 'replied', 'booked', 'left_segment', 'merged', 'appointment_reverted', 'rebooked', 'campaign_ended', 'campaign_cancelled', 'steps_changed', 'baseline')),
	CONSTRAINT "campaign_enrollments_stop_pair" CHECK (("campaign_enrollments"."status" IN ('stopped', 'excluded')) = ("campaign_enrollments"."stop_reason" IS NOT NULL)),
	CONSTRAINT "campaign_enrollments_excluded_baseline" CHECK ("campaign_enrollments"."status" <> 'excluded' OR "campaign_enrollments"."stop_reason" = 'baseline'),
	CONSTRAINT "campaign_enrollments_stopped_reason" CHECK ("campaign_enrollments"."status" <> 'stopped' OR "campaign_enrollments"."stop_reason" <> 'baseline'),
	CONSTRAINT "campaign_enrollments_current_step" CHECK ("campaign_enrollments"."current_step" BETWEEN 1 AND 5),
	CONSTRAINT "campaign_enrollments_ended" CHECK (("campaign_enrollments"."status" = 'active') = ("campaign_enrollments"."ended_at" IS NULL)),
	CONSTRAINT "campaign_enrollments_version" CHECK ("campaign_enrollments"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "campaign_enrollments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "campaigns" DROP CONSTRAINT "campaigns_kind";--> statement-breakpoint
ALTER TABLE "campaigns" DROP CONSTRAINT "campaigns_approved";--> statement-breakpoint
ALTER TABLE "campaigns" ALTER COLUMN "segment_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ALTER COLUMN "template" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "trigger" jsonb;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "steps" jsonb;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "segment_baseline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "last_tick_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "campaign_enrollments_campaign_status_step_idx" ON "campaign_enrollments" USING btree ("tenant_id","campaign_id","status","current_step");--> statement-breakpoint
CREATE INDEX "campaign_enrollments_customer_active_idx" ON "campaign_enrollments" USING btree ("tenant_id","customer_id") WHERE "campaign_enrollments"."status" = 'active';--> statement-breakpoint
CREATE INDEX "campaign_enrollments_appointment_idx" ON "campaign_enrollments" USING btree ("tenant_id","appointment_id") WHERE "campaign_enrollments"."appointment_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "campaign_enrollments_campaign_created_idx" ON "campaign_enrollments" USING btree ("tenant_id","campaign_id","created_at");--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_kind_config" CHECK (("campaigns"."kind" = 'broadcast' AND "campaigns"."segment_id" IS NOT NULL AND "campaigns"."template" IS NOT NULL
        AND "campaigns"."trigger" IS NULL AND "campaigns"."steps" IS NULL)
        OR ("campaigns"."kind" <> 'broadcast' AND "campaigns"."template" IS NULL AND "campaigns"."trigger" IS NOT NULL AND "campaigns"."steps" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_trigger" CHECK ("campaigns"."trigger" IS NULL OR coalesce(jsonb_typeof("campaigns"."trigger") = 'object'
        AND octet_length("campaigns"."trigger"::text) <= 4096 AND jsonb_typeof("campaigns"."trigger"->'type') = 'string'
        AND CASE "campaigns"."kind"
          WHEN 'event' THEN "campaigns"."trigger"->>'type' IN ('appointment_completed', 'birthday', 'new_customer')
          WHEN 'drip' THEN "campaigns"."trigger"->>'type' IN ('appointment_completed', 'birthday', 'new_customer', 'segment_entry')
          WHEN 'reactivation' THEN "campaigns"."trigger"->>'type' = 'reactivation'
          ELSE false END, false));--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_trigger_segment" CHECK (coalesce("campaigns"."trigger"->>'type', '') <> 'segment_entry' OR "campaigns"."segment_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_steps" CHECK ("campaigns"."steps" IS NULL OR coalesce(CASE WHEN jsonb_typeof("campaigns"."steps") = 'array' THEN
        octet_length("campaigns"."steps"::text) <= 16384 AND jsonb_array_length("campaigns"."steps") BETWEEN 1 AND 5
        AND jsonb_array_length(jsonb_path_query_array("campaigns"."steps",
          'strict $[*] ? (@.type() == "object" && @.delayDays.type() == "number" && @.delayDays >= 0 && @.delayDays <= 60 && @.delayDays.floor() == @.delayDays && @.template.type() == "string" && @.template like_regex "^.{1,250}(.{250}){0,3}$" flag "s")',
          '{}'::jsonb, true)) = jsonb_array_length("campaigns"."steps")
        AND (("campaigns"."kind" = 'drip' AND jsonb_array_length("campaigns"."steps") >= 2)
          OR ("campaigns"."kind" IN ('event', 'reactivation') AND jsonb_array_length("campaigns"."steps") = 1
            AND "campaigns"."steps"->0->'delayDays' = '0'::jsonb))
        ELSE false END, false));--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_ends_at" CHECK (("campaigns"."kind" <> 'broadcast' OR "campaigns"."ends_at" IS NULL)
        AND ("campaigns"."kind" = 'broadcast' OR "campaigns"."ends_at" IS NOT NULL OR "campaigns"."status" IN ('draft', 'rejected', 'cancelled'))
        AND ("campaigns"."ends_at" IS NULL OR "campaigns"."starts_at" IS NULL OR "campaigns"."ends_at" > "campaigns"."starts_at"));--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_kind" CHECK ("campaigns"."kind" IN ('broadcast', 'event', 'drip', 'reactivation'));--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_approved" CHECK ("campaigns"."status" NOT IN ('scheduled', 'running', 'paused', 'auto_paused', 'completed') OR ("campaigns"."rules_snapshot" IS NOT NULL AND "campaigns"."approved_at" IS NOT NULL AND ("campaigns"."segment_id" IS NULL OR "campaigns"."filter_snapshot" IS NOT NULL)));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "campaign_enrollments" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "campaign_enrollments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "campaign_enrollments" FROM PUBLIC, spa_app, spa_platform, spa_gateway, spa_relay;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "campaign_enrollments" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("status", "stop_reason", "current_step", "ended_at", "version", "updated_at") ON TABLE "campaign_enrollments" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."campaign_enrollments"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
GRANT UPDATE ("trigger", "steps", "ends_at", "segment_baseline_at", "last_tick_at") ON TABLE "campaigns" TO spa_app;
