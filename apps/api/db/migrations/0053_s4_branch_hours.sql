-- S4-02a2; erd.md §2.2, §7 decision 35, §14; CLAUDE.md invariant 1; tenant-data and
-- db-migration skills. Hand-written, no snapshot (as 0030-0052).
-- Branch opening hours, closures and booking settings. spa_app only: SELECT, INSERT, column UPDATE;
-- DELETE on opening hours and closures only; no right for spa_platform, spa_gateway or spa_relay;
-- no SECURITY DEFINER, no RLS exception.
-- auto_approve stays false (CHECK, US-BKG-18) until the owner decides and a migration drops it.
-- no_overlap (SECURITY INVOKER, NEW.tenant_id only) locks the branch's branch_booking_settings
-- row, so concurrent writers of one branch are serialized; 23P01 for an overlap (apart from the
-- 23514 of the domain CHECKs), P0002 when the branch has no settings row yet.
-- Safe in one transaction: only new tables, a function, triggers and GRANTs.
-- Rollback: BEGIN; DROP TABLE "branch_opening_hours"; DROP FUNCTION
-- "public"."branch_opening_hours_no_overlap"(); DROP TABLE "branch_closures";
-- DROP TABLE "branch_booking_settings"; COMMIT; (no other table references them yet).
CREATE TABLE "branch_booking_settings" (
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"min_lead_minutes" integer DEFAULT 60 NOT NULL,
	"max_advance_days" integer DEFAULT 14 NOT NULL,
	"slot_step_minutes" integer DEFAULT 15 NOT NULL,
	"auto_approve" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branch_booking_settings_pkey" PRIMARY KEY("tenant_id","branch_id"),
	CONSTRAINT "branch_booking_settings_min_lead_minutes_range" CHECK ("min_lead_minutes" BETWEEN 0 AND 10080),
	CONSTRAINT "branch_booking_settings_max_advance_days_range" CHECK ("max_advance_days" BETWEEN 1 AND 90),
	CONSTRAINT "branch_booking_settings_slot_step_minutes" CHECK ("slot_step_minutes" IN (5, 10, 15, 30, 60)),
	CONSTRAINT "branch_booking_settings_auto_approve_off" CHECK ("auto_approve" = false),
	CONSTRAINT "branch_booking_settings_lead_within_advance" CHECK ("min_lead_minutes" < "max_advance_days" * 1440),
	CONSTRAINT "branch_booking_settings_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "branch_booking_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "branch_opening_hours" (
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"weekday" smallint NOT NULL,
	"opens_at" time NOT NULL,
	"closes_at" time NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branch_opening_hours_pkey" PRIMARY KEY("tenant_id","branch_id","weekday","opens_at"),
	CONSTRAINT "branch_opening_hours_weekday_range" CHECK ("weekday" BETWEEN 1 AND 7),
	CONSTRAINT "branch_opening_hours_span" CHECK ("opens_at" < "closes_at"),
	CONSTRAINT "branch_opening_hours_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "branch_opening_hours" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "branch_closures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"closed_on" date NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branch_closures_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "branch_closures_branch_day_key" UNIQUE("tenant_id","branch_id","closed_on"),
	CONSTRAINT "branch_closures_reason_length" CHECK (char_length("reason") <= 200),
	CONSTRAINT "branch_closures_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "branch_closures" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Every FK (tenant_id, branch_id) is the leading prefix of the table's PK or of
-- branch_closures_branch_day_key, so no extra index is needed.
-- ===== Overlap guard. The settings row lock serializes writers of one branch; under read
-- committed the next statement then sees the other writer's committed range.
CREATE FUNCTION "public"."branch_opening_hours_no_overlap"() RETURNS trigger
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
 PERFORM 1 FROM "public"."branch_booking_settings" s
  WHERE (s.tenant_id, s.branch_id) = (NEW.tenant_id, NEW.branch_id) FOR UPDATE;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'branch_opening_hours needs the branch_booking_settings row first' USING ERRCODE = 'P0002';
 END IF;
 PERFORM 1 FROM "public"."branch_opening_hours" o
  WHERE (o.tenant_id, o.branch_id, o.weekday) = (NEW.tenant_id, NEW.branch_id, NEW.weekday)
   AND o.opens_at <> NEW.opens_at AND o.opens_at < NEW.closes_at AND o.closes_at > NEW.opens_at;
 IF FOUND THEN
  RAISE EXCEPTION 'branch_opening_hours ranges of one weekday may not overlap' USING ERRCODE = '23P01';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."branch_opening_hours_no_overlap"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "no_overlap" BEFORE INSERT OR UPDATE OF "closes_at" ON "public"."branch_opening_hours" FOR EACH ROW EXECUTE FUNCTION "public"."branch_opening_hours_no_overlap"();
--> statement-breakpoint
-- ===== RLS, grants (erd.md §2.2), TRUNCATE guard. FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "branch_booking_settings" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "branch_booking_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "branch_booking_settings" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "branch_booking_settings" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("max_advance_days", "min_lead_minutes", "slot_step_minutes", "updated_at") ON TABLE "branch_booking_settings" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."branch_booking_settings" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "branch_opening_hours" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "branch_opening_hours" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "branch_opening_hours" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "branch_opening_hours" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("closes_at", "updated_at") ON TABLE "branch_opening_hours" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."branch_opening_hours" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "branch_closures" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "branch_closures" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "branch_closures" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "branch_closures" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("reason", "updated_at") ON TABLE "branch_closures" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."branch_closures" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
