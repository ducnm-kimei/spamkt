-- S4-03b; erd.md §2.2, §7 decisions 34, 37, 38, 39, §14; CLAUDE.md invariants 1 and 7;
-- tenant-data and db-migration skills. Hand-written, no snapshot (as 0030-0055).
-- booking_links: one bearer link per row, stored as a 32-byte SHA-256 digest only (no column holds
-- a raw token; the pattern of user_credential_tokens, §4), bound to the branch of the conversation
-- that created it (decision 37). Never hard-deleted (decision 38): spa_app SELECT, INSERT by column
-- (never revoked_at, created_at, updated_at), UPDATE of revoked_at and updated_at only; revoked_at
-- keeps its first value (keep_once_set, 0017).
-- appointment_holds: temporary slot holds (decision 39): spa_app SELECT, INSERT by column (never
-- released_at, created_at, updated_at), UPDATE of released_at and updated_at only, DELETE only of a
-- released or expired row (delete_guard = refuse_live_delete, 0018); released_at keeps its first
-- value. No right for spa_platform, spa_gateway or spa_relay; no definer-rights function, no RLS
-- exception (the public booking page runs as spa_app inside withTenant).
-- Beyond the ERD table: UNIQUE (tenant_id, id, branch_id) on booking_links; the proposal link FK
-- to its appointment, the hold FKs to its link and its appointment and the appointments FK to its
-- link all carry branch_id (a link, a hold or an appointment never leaves the branch of the
-- others, decision 37); CHECK caps on expires_at (a link
-- lives at most 7 days, a booking hold 15 minutes, a proposal hold 24 hours).
-- created_at is the transaction now(): services must compute expires_at in SQL as
-- now() + interval '...', never from the Node clock, or the expiry caps reject the row (23514).
-- Double booking is still prevented by row locks in S4-06 (decision 34: resources then
-- branch_performers, FOR NO KEY UPDATE), not by a database constraint.
-- Safe in one transaction: new tables, indexes, triggers, GRANTs and one FK on appointments, whose
-- booking_link_id is null on every existing row (no booking_links row existed before), so the FK
-- validates without data change (row by row, see the REVOKE / GRANT pair below).
-- Rollback: BEGIN; ALTER TABLE "appointments" DROP CONSTRAINT "appointments_booking_link_fk";
-- DROP INDEX "appointments_booking_link_idx"; DROP TABLE "appointment_holds";
-- DROP TABLE "booking_links"; COMMIT;
CREATE TABLE "booking_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"appointment_id" uuid,
	"token_digest" bytea NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "booking_links_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "booking_links_tenant_id_id_branch_id_key" UNIQUE("tenant_id","id","branch_id"),
	CONSTRAINT "booking_links_token_digest_key" UNIQUE("tenant_id","token_digest"),
	CONSTRAINT "booking_links_token_digest_length" CHECK (octet_length("token_digest") = 32),
	CONSTRAINT "booking_links_purpose" CHECK ("purpose" IN ('booking','proposal')),
	CONSTRAINT "booking_links_purpose_appointment" CHECK (("purpose" = 'proposal') = ("appointment_id" IS NOT NULL)),
	CONSTRAINT "booking_links_expiry_window" CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '7 days'),
	CONSTRAINT "booking_links_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id"),
	CONSTRAINT "booking_links_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id","branch_id") REFERENCES "public"."conversations"("tenant_id","id","branch_id"),
	CONSTRAINT "booking_links_appointment_fk" FOREIGN KEY ("tenant_id","appointment_id","branch_id") REFERENCES "public"."appointments"("tenant_id","id","branch_id"),
	CONSTRAINT "booking_links_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."users"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "booking_links" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "booking_links_customer_idx" ON "booking_links" USING btree ("tenant_id", "customer_id", "branch_id", "purpose", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX "booking_links_appointment_idx" ON "booking_links" USING btree ("tenant_id", "appointment_id") WHERE "appointment_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "booking_links_conversation_idx" ON "booking_links" USING btree ("tenant_id", "conversation_id", "branch_id");
--> statement-breakpoint
CREATE INDEX "booking_links_created_by_idx" ON "booking_links" USING btree ("tenant_id", "created_by");
--> statement-breakpoint
CREATE TABLE "appointment_holds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"booking_link_id" uuid,
	"appointment_id" uuid,
	"branch_id" uuid NOT NULL,
	"resource_id" uuid,
	"performer_user_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"blocked_until" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appointment_holds_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "appointment_holds_kind" CHECK ("kind" IN ('booking','proposal')),
	CONSTRAINT "appointment_holds_kind_booking_link" CHECK (("kind" = 'booking') = ("booking_link_id" IS NOT NULL)),
	CONSTRAINT "appointment_holds_kind_appointment" CHECK (("kind" = 'proposal') = ("appointment_id" IS NOT NULL)),
	CONSTRAINT "appointment_holds_time_order" CHECK ("starts_at" < "ends_at" AND "ends_at" <= "blocked_until"),
	CONSTRAINT "appointment_holds_expiry_window" CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + CASE "kind" WHEN 'booking' THEN interval '15 minutes' ELSE interval '24 hours' END),
	CONSTRAINT "appointment_holds_booking_link_fk" FOREIGN KEY ("tenant_id","booking_link_id","branch_id") REFERENCES "public"."booking_links"("tenant_id","id","branch_id"),
	CONSTRAINT "appointment_holds_appointment_fk" FOREIGN KEY ("tenant_id","appointment_id","branch_id") REFERENCES "public"."appointments"("tenant_id","id","branch_id"),
	CONSTRAINT "appointment_holds_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id"),
	CONSTRAINT "appointment_holds_resource_fk" FOREIGN KEY ("tenant_id","branch_id","resource_id") REFERENCES "public"."resources"("tenant_id","branch_id","id"),
	CONSTRAINT "appointment_holds_performer_fk" FOREIGN KEY ("tenant_id","branch_id","performer_user_id") REFERENCES "public"."branch_performers"("tenant_id","branch_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "appointment_holds" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE UNIQUE INDEX "appointment_holds_open_link_key" ON "appointment_holds" USING btree ("tenant_id", "booking_link_id") WHERE "kind" = 'booking' AND "released_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "appointment_holds_open_proposal_key" ON "appointment_holds" USING btree ("tenant_id", "appointment_id") WHERE "kind" = 'proposal' AND "released_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "appointment_holds_performer_idx" ON "appointment_holds" USING btree ("tenant_id", "performer_user_id", "starts_at");
--> statement-breakpoint
CREATE INDEX "appointment_holds_resource_idx" ON "appointment_holds" USING btree ("tenant_id", "resource_id", "starts_at") WHERE "resource_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "appointment_holds_expiry_idx" ON "appointment_holds" USING btree ("tenant_id", "expires_at");
--> statement-breakpoint
CREATE INDEX "appointment_holds_branch_idx" ON "appointment_holds" USING btree ("tenant_id", "branch_id");
--> statement-breakpoint
-- An appointment made from a link stays at the branch of that link. appointments has FORCE RLS, so
-- the owner's one-query FK validation would run under the tenant policy without app.tenant_id and
-- fail; without SELECT for the owner, PostgreSQL validates row by row through the RI triggers
-- instead (the pattern of customers_merged_into_fk, 0044). SELECT is granted back right after.
REVOKE SELECT ON TABLE "appointments" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_booking_link_fk" FOREIGN KEY ("tenant_id","booking_link_id","branch_id") REFERENCES "public"."booking_links"("tenant_id","id","branch_id");
--> statement-breakpoint
GRANT SELECT ON TABLE "appointments" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "appointments_booking_link_idx" ON "appointments" USING btree ("tenant_id", "booking_link_id") WHERE "booking_link_id" IS NOT NULL;
--> statement-breakpoint
-- ===== RLS, grants (erd.md §2.2), final markers, delete and TRUNCATE guards. FORCE applies to the
-- owner too.
CREATE POLICY "tenant_isolation" ON "booking_links" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "booking_links" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "booking_links" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "booking_links" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "customer_id", "branch_id", "conversation_id", "purpose", "appointment_id", "token_digest", "expires_at", "created_by") ON TABLE "booking_links" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("revoked_at", "updated_at") ON TABLE "booking_links" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "revoked_final" BEFORE UPDATE OF "revoked_at" ON "public"."booking_links"
	FOR EACH ROW EXECUTE FUNCTION "public"."keep_once_set"('revoked_at');
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."booking_links" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "appointment_holds" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "appointment_holds" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "appointment_holds" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, DELETE ON TABLE "appointment_holds" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "kind", "booking_link_id", "appointment_id", "branch_id", "resource_id", "performer_user_id", "starts_at", "ends_at", "blocked_until", "expires_at") ON TABLE "appointment_holds" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("released_at", "updated_at") ON TABLE "appointment_holds" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "released_final" BEFORE UPDATE OF "released_at" ON "public"."appointment_holds"
	FOR EACH ROW EXECUTE FUNCTION "public"."keep_once_set"('released_at');
--> statement-breakpoint
CREATE TRIGGER "delete_guard" BEFORE DELETE ON "public"."appointment_holds"
	FOR EACH ROW EXECUTE FUNCTION "public"."refuse_live_delete"('released_at', 'expires_at');
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."appointment_holds" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
