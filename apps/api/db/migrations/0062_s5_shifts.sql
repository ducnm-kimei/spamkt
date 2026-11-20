-- S5-02b; erd.md sections 2.2 and 15. Hand-written, no snapshot.
-- One row per work shift segment. Overlap is checked by the scheduling service.
-- Only spa_app gets shift access, under forced tenant RLS; updates are column-scoped.
-- Existing booking settings stay opted out. The constant default needs no backfill.
-- Safe in one transaction after 0061. Rollback before any dependent migrations:
-- BEGIN; ALTER TABLE "branch_booking_settings" DROP COLUMN "use_shifts"; DROP TABLE "shifts"; COMMIT;
CREATE TABLE "shifts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"template_id" uuid,
	"work_date" date NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"created_by" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shifts_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "shifts_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id"),
	CONSTRAINT "shifts_performer_fk" FOREIGN KEY ("tenant_id", "branch_id", "user_id") REFERENCES "public"."branch_performers" ("tenant_id", "branch_id", "user_id"),
	CONSTRAINT "shifts_template_fk" FOREIGN KEY ("tenant_id", "template_id", "branch_id") REFERENCES "public"."shift_templates" ("tenant_id", "id", "branch_id"),
	CONSTRAINT "shifts_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "shifts_range" CHECK ("starts_at" < "ends_at"),
	-- Keep epoch numeric so rounding to bigint cannot hide fractional seconds.
	CONSTRAINT "shifts_starts_step" CHECK (extract(epoch FROM "starts_at") % 300 = 0),
	CONSTRAINT "shifts_ends_step" CHECK (extract(epoch FROM "ends_at") % 300 = 0),
	CONSTRAINT "shifts_work_date_start" CHECK ("work_date" = ("starts_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date),
	CONSTRAINT "shifts_work_date_end" CHECK ("work_date" = ("ends_at" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date),
	CONSTRAINT "shifts_version_positive" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE INDEX "shifts_user_starts_idx" ON "shifts" USING btree ("tenant_id", "user_id", "starts_at");
--> statement-breakpoint
CREATE INDEX "shifts_branch_starts_idx" ON "shifts" USING btree ("tenant_id", "branch_id", "starts_at");
--> statement-breakpoint
CREATE INDEX "shifts_performer_idx" ON "shifts" USING btree ("tenant_id", "branch_id", "user_id");
--> statement-breakpoint
CREATE INDEX "shifts_template_idx" ON "shifts" USING btree ("tenant_id", "template_id", "branch_id") WHERE "template_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "shifts_created_by_idx" ON "shifts" USING btree ("tenant_id", "created_by");
--> statement-breakpoint
ALTER TABLE "shifts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "shifts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "shifts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "shifts" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "shifts" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("starts_at", "ends_at", "version", "updated_at") ON TABLE "shifts" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."shifts" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
ALTER TABLE "branch_booking_settings" ADD COLUMN "use_shifts" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("use_shifts") ON TABLE "branch_booking_settings" TO spa_app;
