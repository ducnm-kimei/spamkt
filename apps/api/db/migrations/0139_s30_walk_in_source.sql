-- S30-01a; owner decision V7 (docs/plan/decisions/2026-12-23-balance-voucher-walkin.md); erd.md §7
-- decision 102; CLAUDE.md invariant 1; tenant-data and db-migration skills. Hand-written, no
-- snapshot (as 0107). Schema only: no service writes the new values yet.
-- appointments: source 'walk_in' (created at the counter, always with created_by, like 'staff') and
-- the nullable customer_package_item_id, the package line the staff member chose to deduct from
-- (walk_in rows only). The column is set at INSERT only: spa_app holds table-level INSERT and gets no
-- UPDATE on it. It is not in keys_final, because the FK's own SET NULL has to change it.
-- ON DELETE SET NULL names the column: a plain SET NULL would also null tenant_id.
-- Safe in one transaction: new nullable column without a default (null on every existing row), CHECKs
-- that every existing row satisfies, no enum value. The FK validates row by row: without the owner's
-- SELECT, PostgreSQL skips the join query that FORCE RLS refuses without a tenant (REVOKE / GRANT
-- pair, as 0056 and 0107).
-- Rollback (only while no walk_in row exists): BEGIN; DROP INDEX "appointments_package_item_idx";
-- ALTER TABLE "appointments" DROP COLUMN "customer_package_item_id"; (drops its FK and CHECK too)
-- ALTER TABLE "appointments" DROP CONSTRAINT "appointments_source";
-- ALTER TABLE "appointments" ADD CONSTRAINT "appointments_source" CHECK ("source" IN ('booking_link','staff','customer_app'));
-- ALTER TABLE "appointments" DROP CONSTRAINT "appointments_source_creator";
-- ALTER TABLE "appointments" ADD CONSTRAINT "appointments_source_creator" CHECK (("source" = 'staff') = ("created_by" IS NOT NULL)); COMMIT;
ALTER TABLE "appointments" DROP CONSTRAINT "appointments_source";
--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_source" CHECK ("source" IN ('booking_link','staff','customer_app','walk_in'));
--> statement-breakpoint
ALTER TABLE "appointments" DROP CONSTRAINT "appointments_source_creator";
--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_source_creator" CHECK (("source" IN ('staff','walk_in')) = ("created_by" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "customer_package_item_id" uuid;
--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_package_item_source" CHECK ("customer_package_item_id" IS NULL OR "source" = 'walk_in');
--> statement-breakpoint
REVOKE SELECT ON TABLE "appointments" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_package_item_fk" FOREIGN KEY ("tenant_id","customer_package_item_id") REFERENCES "public"."customer_package_items"("tenant_id","id") ON DELETE SET NULL ("customer_package_item_id");
--> statement-breakpoint
GRANT SELECT ON TABLE "appointments" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "appointments_package_item_idx" ON "appointments" USING btree ("tenant_id","customer_package_item_id") WHERE "customer_package_item_id" IS NOT NULL;
