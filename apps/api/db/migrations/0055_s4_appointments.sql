-- S4-03a; erd.md §2.2, §7 decisions 34, 36, §14; CLAUDE.md invariants 1, 7, 8; tenant-data and
-- db-migration skills. Hand-written, no snapshot (as 0030-0054).
-- Appointments and their append-only status history. spa_app only: appointments SELECT, INSERT,
-- UPDATE of the 14 mutable columns (no DELETE; the keys and the customer-supplied fields stay as
-- written); appointment_status_history SELECT, INSERT by column (created_at is the server clock),
-- no UPDATE or DELETE. No right for spa_platform, spa_gateway or spa_relay; no definer-rights function,
-- no RLS exception. Free text (customer_note, internal_note, reason) and contact fields never
-- leave their columns.
-- No anti-overlap constraint in the database (decision 34): S4-06 serialises writers by locking
-- the resources and branch_performers rows, then checks overlap; the indexes below serve it.
-- Beyond the ERD table: UNIQUE (tenant_id, id, branch_id) (the target of the same-branch proposal
-- hold FK of 0056) and the keys_final trigger (refuse_column_change on the final keys, for every
-- role including the owner). The FK of booking_link_id to booking_links arrives in 0056.
-- Safe in one transaction: only new tables, indexes, triggers and GRANTs.
-- Rollback: BEGIN; DROP TABLE "appointment_status_history"; DROP TABLE "appointments"; COMMIT;
-- (no other table references them yet).
CREATE TABLE "appointments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"performer_user_id" uuid,
	"preferred_performer_user_id" uuid,
	"resource_id" uuid,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"blocked_until" timestamp with time zone NOT NULL,
	"proposed_starts_at" timestamp with time zone,
	"proposed_ends_at" timestamp with time zone,
	"proposed_expires_at" timestamp with time zone,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"booking_link_id" uuid,
	"created_by" uuid,
	"customer_note" text,
	"internal_note" text,
	"contact_name" text,
	"contact_phone_e164" text,
	"consent_text_version" text,
	"consented_at" timestamp with time zone,
	"customer_not_notified" boolean DEFAULT false NOT NULL,
	"idempotency_key" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appointments_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "appointments_tenant_id_id_branch_id_key" UNIQUE("tenant_id","id","branch_id"),
	CONSTRAINT "appointments_status" CHECK ("status" IN ('pending','proposed','confirmed','rejected','checked_in','in_progress','completed','cancelled','no_show')),
	CONSTRAINT "appointments_source" CHECK ("source" IN ('booking_link','staff')),
	CONSTRAINT "appointments_time_order" CHECK ("starts_at" < "ends_at" AND "ends_at" <= "blocked_until"),
	CONSTRAINT "appointments_performer_required" CHECK ("status" IN ('rejected','cancelled') OR "performer_user_id" IS NOT NULL),
	CONSTRAINT "appointments_proposal_complete" CHECK (num_nulls("proposed_starts_at", "proposed_ends_at", "proposed_expires_at") IN (0, 3)),
	CONSTRAINT "appointments_proposal_required" CHECK ("status" <> 'proposed' OR "proposed_starts_at" IS NOT NULL),
	CONSTRAINT "appointments_proposal_order" CHECK ("proposed_starts_at" < "proposed_ends_at"),
	CONSTRAINT "appointments_consent_pair" CHECK (("consent_text_version" IS NULL) = ("consented_at" IS NULL)),
	CONSTRAINT "appointments_consent_required" CHECK ("source" <> 'booking_link' OR "consented_at" IS NOT NULL),
	CONSTRAINT "appointments_consent_text_version_format" CHECK ("consent_text_version" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$'),
	CONSTRAINT "appointments_source_link" CHECK (("source" = 'booking_link') = ("booking_link_id" IS NOT NULL)),
	CONSTRAINT "appointments_source_creator" CHECK (("source" = 'staff') = ("created_by" IS NOT NULL)),
	CONSTRAINT "appointments_customer_note_length" CHECK (char_length("customer_note") <= 500),
	CONSTRAINT "appointments_internal_note_length" CHECK (char_length("internal_note") <= 1000),
	CONSTRAINT "appointments_contact_name_length" CHECK (char_length("contact_name") BETWEEN 1 AND 200),
	CONSTRAINT "appointments_contact_phone_format" CHECK ("contact_phone_e164" ~ '^\+[1-9][0-9]{6,14}$'),
	CONSTRAINT "appointments_idempotency_key_length" CHECK (char_length("idempotency_key") BETWEEN 8 AND 64),
	CONSTRAINT "appointments_version_positive" CHECK ("version" >= 1),
	CONSTRAINT "appointments_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id"),
	CONSTRAINT "appointments_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id"),
	CONSTRAINT "appointments_service_fk" FOREIGN KEY ("tenant_id","branch_id","service_id") REFERENCES "public"."branch_services"("tenant_id","branch_id","service_id"),
	CONSTRAINT "appointments_performer_fk" FOREIGN KEY ("tenant_id","branch_id","performer_user_id") REFERENCES "public"."branch_performers"("tenant_id","branch_id","user_id"),
	CONSTRAINT "appointments_preferred_performer_fk" FOREIGN KEY ("tenant_id","branch_id","preferred_performer_user_id") REFERENCES "public"."branch_performers"("tenant_id","branch_id","user_id"),
	CONSTRAINT "appointments_resource_fk" FOREIGN KEY ("tenant_id","branch_id","resource_id") REFERENCES "public"."resources"("tenant_id","branch_id","id"),
	CONSTRAINT "appointments_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."users"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "appointments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "appointments_branch_day_idx" ON "appointments" USING btree ("tenant_id", "branch_id", "starts_at");
--> statement-breakpoint
CREATE INDEX "appointments_performer_idx" ON "appointments" USING btree ("tenant_id", "performer_user_id", "starts_at") WHERE "performer_user_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "appointments_resource_idx" ON "appointments" USING btree ("tenant_id", "resource_id", "starts_at") WHERE "resource_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "appointments_customer_idx" ON "appointments" USING btree ("tenant_id", "customer_id", "starts_at" DESC);
--> statement-breakpoint
CREATE INDEX "appointments_open_idx" ON "appointments" USING btree ("tenant_id", "branch_id", "created_at") WHERE "status" IN ('pending','proposed');
--> statement-breakpoint
CREATE INDEX "appointments_proposal_expiry_idx" ON "appointments" USING btree ("tenant_id", "proposed_expires_at") WHERE "status" = 'proposed';
--> statement-breakpoint
CREATE UNIQUE INDEX "appointments_open_link_key" ON "appointments" USING btree ("tenant_id", "booking_link_id") WHERE "status" IN ('pending','proposed') AND "booking_link_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "appointments_idempotency_key" ON "appointments" USING btree ("tenant_id", "booking_link_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "appointments_service_idx" ON "appointments" USING btree ("tenant_id", "service_id");
--> statement-breakpoint
CREATE INDEX "appointments_preferred_performer_idx" ON "appointments" USING btree ("tenant_id", "preferred_performer_user_id") WHERE "preferred_performer_user_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "appointments_created_by_idx" ON "appointments" USING btree ("tenant_id", "created_by") WHERE "created_by" IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER "keys_final" BEFORE UPDATE ON "public"."appointments" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_column_change"('customer_id', 'branch_id', 'service_id', 'source', 'booking_link_id', 'created_by');
--> statement-breakpoint
CREATE TABLE "appointment_status_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"appointment_id" uuid NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_user_id" uuid,
	"reason_code" text,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "appointment_status_history_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "appointment_status_history_to_status" CHECK ("to_status" IN ('pending','proposed','confirmed','rejected','checked_in','in_progress','completed','cancelled','no_show')),
	CONSTRAINT "appointment_status_history_from_status" CHECK ("from_status" IN ('pending','proposed','confirmed','rejected','checked_in','in_progress','completed','cancelled','no_show')),
	CONSTRAINT "appointment_status_history_actor_kind" CHECK ("actor_kind" IN ('user','customer','system')),
	CONSTRAINT "appointment_status_history_actor_pair" CHECK (("actor_kind" = 'user') = ("actor_user_id" IS NOT NULL)),
	CONSTRAINT "appointment_status_history_reason_code_format" CHECK ("reason_code" ~ '^[a-z][a-z0-9_]{0,39}$'),
	CONSTRAINT "appointment_status_history_reason_length" CHECK (char_length("reason") <= 300),
	CONSTRAINT "appointment_status_history_appointment_fk" FOREIGN KEY ("tenant_id","appointment_id") REFERENCES "public"."appointments"("tenant_id","id"),
	CONSTRAINT "appointment_status_history_actor_fk" FOREIGN KEY ("tenant_id","actor_user_id") REFERENCES "public"."users"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "appointment_status_history" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "appointment_status_history_appointment_idx" ON "appointment_status_history" USING btree ("tenant_id", "appointment_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX "appointment_status_history_actor_idx" ON "appointment_status_history" USING btree ("tenant_id", "actor_user_id") WHERE "actor_user_id" IS NOT NULL;
--> statement-breakpoint
-- ===== RLS, grants (erd.md §2.2), append-only and TRUNCATE guards. FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "appointments" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "appointments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "appointments" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "appointments" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("blocked_until", "customer_not_notified", "ends_at", "internal_note", "performer_user_id", "preferred_performer_user_id", "proposed_ends_at", "proposed_expires_at", "proposed_starts_at", "resource_id", "starts_at", "status", "updated_at", "version") ON TABLE "appointments" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."appointments" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "appointment_status_history" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "appointment_status_history" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "appointment_status_history" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "appointment_status_history" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("actor_kind", "actor_user_id", "appointment_id", "from_status", "id", "reason", "reason_code", "tenant_id", "to_status") ON TABLE "appointment_status_history" TO spa_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "appointment_status_history" FROM spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."appointment_status_history" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."appointment_status_history" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
