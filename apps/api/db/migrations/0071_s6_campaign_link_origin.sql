-- S6-09a; CLAUDE.md invariants 1, 6; erd.md section 16 "campaigns". Hand-written, no snapshot.
-- campaigns.link_origin: the http(s) origin of the approve/schedule request (scheme, host, optional
-- port, no path), so the S6-09c worker builds campaign booking links on the tenant's own host.
-- Nullable, no default: catalog-only ADD COLUMN, every existing row is NULL so the CHECK validates
-- nothing. spa_app gets column UPDATE as for the other mutable columns (0067), INSERT is already
-- table-wide. Locks: ACCESS EXCLUSIVE on campaigns (ADD COLUMN, ADD CONSTRAINT), held to the end of
-- the migrate transaction; small table. Safe in one transaction after 0070. Rollback before any
-- dependent migration:
-- BEGIN; ALTER TABLE "campaigns" DROP CONSTRAINT "campaigns_link_origin_format", DROP COLUMN "link_origin"; COMMIT;
ALTER TABLE "campaigns" ADD COLUMN "link_origin" text;
--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_link_origin_format" CHECK ("link_origin" IS NULL OR "link_origin" ~ '^https?://[a-z0-9.-]+(:[0-9]{1,5})?$');
--> statement-breakpoint
GRANT UPDATE ("link_origin") ON TABLE "campaigns" TO spa_app;
