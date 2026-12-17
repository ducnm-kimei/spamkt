-- S12-01a; erd.md §2.2 and §7 decision 75; Q-37 (a); CLAUDE.md invariant 1; tenant-data and
-- db-migration skills. Hand-written, no snapshot (as 0030-0106).
-- Customer-portal booking schema only (no service code here):
-- appointment_holds: new kind 'portal' with a nullable customer_id (tenant-scoped FK to customers);
-- (kind = 'portal') = (customer_id IS NOT NULL), so a booking or proposal hold never carries a
-- customer and a portal hold has no booking link or appointment (existing kind_booking_link and
-- kind_appointment checks already force that); a portal hold lives at most 15 minutes (like a
-- booking hold); at most one live portal hold per customer (partial unique index). spa_app gets
-- INSERT on the new column only (no UPDATE; same grants as the other columns otherwise).
-- appointments: source 'customer_app' (booking_link_id and created_by stay null, the existing
-- appointments_source_link / appointments_source_creator checks), plus a per-customer idempotency
-- unique for customer_app rows.
-- Safe in one transaction: new nullable column (null on every existing row), CHECKs that every
-- existing row satisfies (kind never 'portal', customer_id null), indexes on empty predicates.
-- The FK validates row by row, see the REVOKE / GRANT pair (as 0056).
-- Rollback: BEGIN; DROP INDEX "appointments_customer_app_idempotency_key";
-- ALTER TABLE "appointments" DROP CONSTRAINT "appointments_source";
-- ALTER TABLE "appointments" ADD CONSTRAINT "appointments_source" CHECK ("source" IN ('booking_link','staff'));
-- (delete customer_app appointments first); DROP INDEX "appointment_holds_open_customer_key";
-- (delete portal holds first); restore appointment_holds_expiry_window without 'portal' and
-- appointment_holds_kind without 'portal'; DROP CONSTRAINT "appointment_holds_kind_customer";
-- DROP CONSTRAINT "appointment_holds_customer_fk"; ALTER TABLE "appointment_holds" DROP COLUMN "customer_id"; COMMIT;
ALTER TABLE "appointment_holds" ADD COLUMN "customer_id" uuid;
--> statement-breakpoint
REVOKE SELECT ON TABLE "appointment_holds" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "appointment_holds" ADD CONSTRAINT "appointment_holds_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id");
--> statement-breakpoint
GRANT SELECT ON TABLE "appointment_holds" TO spa_migrator;
--> statement-breakpoint
ALTER TABLE "appointment_holds" DROP CONSTRAINT "appointment_holds_kind";
--> statement-breakpoint
ALTER TABLE "appointment_holds" ADD CONSTRAINT "appointment_holds_kind" CHECK ("kind" IN ('booking','proposal','portal'));
--> statement-breakpoint
ALTER TABLE "appointment_holds" ADD CONSTRAINT "appointment_holds_kind_customer" CHECK (("kind" = 'portal') = ("customer_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "appointment_holds" DROP CONSTRAINT "appointment_holds_expiry_window";
--> statement-breakpoint
ALTER TABLE "appointment_holds" ADD CONSTRAINT "appointment_holds_expiry_window" CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + CASE "kind" WHEN 'booking' THEN interval '15 minutes' WHEN 'portal' THEN interval '15 minutes' ELSE interval '24 hours' END);
--> statement-breakpoint
CREATE UNIQUE INDEX "appointment_holds_open_customer_key" ON "appointment_holds" USING btree ("tenant_id","customer_id") WHERE "kind" = 'portal' AND "released_at" IS NULL;
--> statement-breakpoint
GRANT INSERT ("customer_id") ON TABLE "appointment_holds" TO spa_app;
--> statement-breakpoint
ALTER TABLE "appointments" DROP CONSTRAINT "appointments_source";
--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_source" CHECK ("source" IN ('booking_link','staff','customer_app'));
--> statement-breakpoint
CREATE UNIQUE INDEX "appointments_customer_app_idempotency_key" ON "appointments" USING btree ("tenant_id","customer_id","idempotency_key") WHERE "source" = 'customer_app' AND "idempotency_key" IS NOT NULL;
