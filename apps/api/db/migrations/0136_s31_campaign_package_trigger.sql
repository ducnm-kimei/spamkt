-- S31-06 (erd.md decision 100; CLAUDE.md invariants 1 and 6; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot (only CHECK constraints change), only a journal entry.
-- Adds the event campaign trigger 'package_expiring' (daysBefore 7 or 1), its enrollment source key
-- 'package:<package id>:<mark>' and the stop reason 'package_changed'. No table, column, grant or
-- policy changes; RLS of 0075 is unchanged.
-- Safe in the migrator's single transaction: every CHECK is only widened, or holds for every
-- existing row (no 'package_expiring' enrollment and no 'package:' key exists yet); text columns, no
-- enum value, no backfill. DROP + ADD under the same names takes ACCESS EXCLUSIVE on campaigns and
-- campaign_enrollments until commit; both are small tables.
-- Rollback (spa_migrator, one transaction), only while no campaign has a 'package_expiring' trigger,
-- no enrollment has that trigger type and no row has reason 'package_changed' (check every tenant):
-- restore campaigns_trigger, campaign_enrollments_trigger_type and campaign_enrollments_stop_reason of
-- 0075, campaign_enrollments_source of 0075 and campaign_enrollments_source_trigger of 0076.
ALTER TABLE "campaigns"
  DROP CONSTRAINT "campaigns_trigger",
  ADD CONSTRAINT "campaigns_trigger" CHECK ("campaigns"."trigger" IS NULL OR coalesce(jsonb_typeof("campaigns"."trigger") = 'object'
        AND octet_length("campaigns"."trigger"::text) <= 4096 AND jsonb_typeof("campaigns"."trigger"->'type') = 'string'
        AND CASE "campaigns"."kind"
          WHEN 'event' THEN "campaigns"."trigger"->>'type' IN ('appointment_completed', 'birthday', 'new_customer')
            OR ("campaigns"."trigger"->>'type' = 'package_expiring' AND coalesce("campaigns"."trigger"->>'daysBefore', '') IN ('7', '1'))
          WHEN 'drip' THEN "campaigns"."trigger"->>'type' IN ('appointment_completed', 'birthday', 'new_customer', 'segment_entry')
          WHEN 'reactivation' THEN "campaigns"."trigger"->>'type' = 'reactivation'
          ELSE false END, false));
--> statement-breakpoint
ALTER TABLE "campaign_enrollments"
  DROP CONSTRAINT "campaign_enrollments_source",
  ADD CONSTRAINT "campaign_enrollments_source" CHECK ("source_key" ~ '^(customer|birthday:[0-9]{4}|package:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(7|1))$'),
  DROP CONSTRAINT "campaign_enrollments_source_trigger",
  ADD CONSTRAINT "campaign_enrollments_source_trigger" CHECK (("trigger_type" = 'birthday') = ("source_key" LIKE 'birthday:%')
    AND (("trigger_type" = 'package_expiring') = ("source_key" LIKE 'package:%'))),
  DROP CONSTRAINT "campaign_enrollments_trigger_type",
  ADD CONSTRAINT "campaign_enrollments_trigger_type" CHECK ("trigger_type" IN ('appointment_completed', 'birthday', 'new_customer', 'segment_entry', 'reactivation', 'package_expiring')),
  DROP CONSTRAINT "campaign_enrollments_stop_reason",
  ADD CONSTRAINT "campaign_enrollments_stop_reason" CHECK ("stop_reason" IN ('opted_out', 'replied', 'booked', 'left_segment', 'merged', 'appointment_reverted', 'rebooked', 'campaign_ended', 'campaign_cancelled', 'steps_changed', 'package_changed', 'baseline'));
