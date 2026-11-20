-- S5-03b; erd.md sections 2 and 15. Hand-written, no snapshot.
-- Deduplicate reminders per tenant, appointment, kind and scheduled start.
-- Only spa_app can read, insert and update delivery metadata under forced tenant RLS.
-- Acknowledgement columns extend the existing column grant and need no backfill.
-- Safe in one transaction after 0063. Rollback before any dependent migrations:
-- BEGIN; DROP TABLE appointment_reminders; ALTER TABLE appointments DROP COLUMN performer_ack_by, DROP COLUMN performer_ack_at; COMMIT;
CREATE TABLE "appointment_reminders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"appointment_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"starts_at" timestamptz NOT NULL,
	"due_at" timestamptz NOT NULL,
	"status" text NOT NULL DEFAULT 'queued',
	"reason_code" text,
	"sent_at" timestamptz,
	"outbound_message_id" uuid,
	"created_at" timestamptz NOT NULL DEFAULT now(),
	"updated_at" timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT "appointment_reminders_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "appointment_reminders_dedupe_key" UNIQUE ("tenant_id", "appointment_id", "kind", "starts_at"),
	CONSTRAINT "appointment_reminders_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id"),
	CONSTRAINT "appointment_reminders_appointment_fk" FOREIGN KEY ("tenant_id", "appointment_id", "branch_id") REFERENCES "public"."appointments" ("tenant_id", "id", "branch_id"),
	CONSTRAINT "appointment_reminders_kind" CHECK ("kind" IN ('reminder_24h', 'reminder_2h')),
	CONSTRAINT "appointment_reminders_status" CHECK ("status" IN ('queued', 'sent', 'skipped', 'failed')),
	CONSTRAINT "appointment_reminders_reason_code_format" CHECK ("reason_code" ~ '^[a-z][a-z0-9_]{0,39}$')
);
--> statement-breakpoint
CREATE INDEX "appointment_reminders_status_due_idx" ON "appointment_reminders" USING btree ("tenant_id", "status", "due_at");
--> statement-breakpoint
CREATE INDEX "appointment_reminders_branch_due_idx" ON "appointment_reminders" USING btree ("tenant_id", "branch_id", "due_at");
--> statement-breakpoint
CREATE INDEX "appointment_reminders_appointment_idx" ON "appointment_reminders" USING btree ("tenant_id", "appointment_id", "branch_id");
--> statement-breakpoint
ALTER TABLE "appointment_reminders" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "appointment_reminders" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "appointment_reminders" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "appointment_reminders" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "appointment_reminders" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("status", "reason_code", "sent_at", "outbound_message_id", "updated_at") ON TABLE "appointment_reminders" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."appointment_reminders" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "performer_ack_at" timestamptz, ADD COLUMN "performer_ack_by" uuid;
--> statement-breakpoint
-- As in 0056, skip the bulk FK check that would evaluate the forced tenant policy without app.tenant_id.
-- PostgreSQL validates through the RI triggers instead. Restore the owner's SELECT in this transaction.
REVOKE SELECT ON TABLE "appointments" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "appointments"
	ADD CONSTRAINT "appointments_performer_ack_by_fk" FOREIGN KEY ("tenant_id", "performer_ack_by") REFERENCES "public"."users" ("tenant_id", "id"),
	ADD CONSTRAINT "appointments_performer_ack_pair" CHECK (("performer_ack_at" IS NULL) = ("performer_ack_by" IS NULL));
--> statement-breakpoint
GRANT SELECT ON TABLE "appointments" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "appointments_performer_ack_by_idx" ON "appointments" USING btree ("tenant_id", "performer_ack_by") WHERE "performer_ack_by" IS NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("performer_ack_at", "performer_ack_by") ON TABLE "appointments" TO spa_app;
