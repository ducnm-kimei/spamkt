-- S6-04b; erd.md decision 47 and section "booking_links.campaign_id"; invariants 1 and 6.
-- Hand-written, no snapshot. Adds nullable booking_links.campaign_id: a campaign booking link
-- stays at the campaign's branch (composite FK to campaigns (tenant_id, id, branch_id), whose
-- UNIQUE campaigns_tenant_id_id_branch_id_key already exists since 0067, so no new key on
-- campaigns), and only purpose = 'booking' may carry it. spa_app may INSERT the column, never UPDATE.
-- A nullable column without default is catalog-only: every existing row is NULL, so the FK and
-- the CHECK validate with nothing to check. Locks: ACCESS EXCLUSIVE on booking_links (ADD COLUMN,
-- ADD CONSTRAINT CHECK), SHARE ROW EXCLUSIVE on campaigns (FK), SHARE on booking_links
-- (CREATE INDEX), held to the end of the migrate transaction; small table. Trigger revoked_final
-- is unchanged. Safe in one transaction after 0069. Rollback before any dependent migrations:
-- BEGIN; DROP INDEX "booking_links_campaign_idx"; ALTER TABLE "booking_links" DROP CONSTRAINT "booking_links_campaign_purpose", DROP CONSTRAINT "booking_links_campaign_fk", DROP COLUMN "campaign_id"; COMMIT;
ALTER TABLE "booking_links" ADD COLUMN "campaign_id" uuid;
--> statement-breakpoint
-- As in 0056/0064: without SELECT the owner skips the bulk FK check that would evaluate the
-- forced tenant policy without app.tenant_id; restored in the same transaction.
REVOKE SELECT ON TABLE "booking_links" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "booking_links"
	ADD CONSTRAINT "booking_links_campaign_fk" FOREIGN KEY ("tenant_id", "campaign_id", "branch_id") REFERENCES "public"."campaigns" ("tenant_id", "id", "branch_id"),
	ADD CONSTRAINT "booking_links_campaign_purpose" CHECK ("campaign_id" IS NULL OR "purpose" = 'booking');
--> statement-breakpoint
GRANT SELECT ON TABLE "booking_links" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "booking_links_campaign_idx" ON "booking_links" USING btree ("tenant_id", "campaign_id", "branch_id") WHERE "campaign_id" IS NOT NULL;
--> statement-breakpoint
GRANT INSERT ("campaign_id") ON TABLE "booking_links" TO spa_app;
