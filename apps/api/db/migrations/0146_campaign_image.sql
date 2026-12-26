-- US-CMP-26 (docs/plan/decisions/2026-12-26-campaign-image.md; CLAUDE.md invariants 1, 6; tenant-data,
-- db-migration). Hand-written, journal entry only (as 0141, 0143, 0144).
-- One image of a broadcast campaign: the object lives under tenants/<tenant_id>/campaign/ and every
-- recipient's attachment row points at that same object (no copy per recipient; nothing deletes
-- attachment objects), so the attachments key CHECK now also admits the campaign prefix.
-- Safe in the migrator's single transaction: nullable columns (no rewrite); the new CHECKs pass for
-- every stored row (all image columns NULL; the attachments CHECK is looser than the old one).
-- ADD CONSTRAINT scans attachments under ACCESS EXCLUSIVE until commit.
-- Rollback (spa_migrator): only while no attachment key starts with tenants/<id>/campaign/ (sent
-- campaign photos do): restore the CHECK of 0036, then DROP COLUMN image_key, image_mime,
-- image_size, image_width, image_height on campaigns.
ALTER TABLE "campaigns"
  ADD COLUMN "image_key" text,
  ADD COLUMN "image_mime" text,
  ADD COLUMN "image_size" integer,
  ADD COLUMN "image_width" integer,
  ADD COLUMN "image_height" integer;
--> statement-breakpoint
ALTER TABLE "campaigns"
  ADD CONSTRAINT "campaigns_image_complete" CHECK (num_nonnulls("image_key", "image_mime", "image_size", "image_width", "image_height") IN (0, 5)),
  ADD CONSTRAINT "campaigns_image_broadcast" CHECK ("kind" = 'broadcast' OR "image_key" IS NULL),
  ADD CONSTRAINT "campaigns_image_key_prefix" CHECK ("image_key" LIKE 'tenants/' || "tenant_id"::text || '/campaign/%' AND char_length("image_key") <= 1024 AND position('..' IN "image_key") = 0),
  ADD CONSTRAINT "campaigns_image_mime" CHECK ("image_mime" IN ('image/jpeg', 'image/png')),
  ADD CONSTRAINT "campaigns_image_size" CHECK ("image_size" BETWEEN 1 AND 5242880),
  ADD CONSTRAINT "campaigns_image_dimensions" CHECK ("image_width" BETWEEN 1 AND 16384 AND "image_height" BETWEEN 1 AND 16384);
--> statement-breakpoint
GRANT UPDATE ("image_key", "image_mime", "image_size", "image_width", "image_height") ON TABLE "campaigns" TO spa_app;
--> statement-breakpoint
ALTER TABLE "attachments"
  DROP CONSTRAINT "attachments_storage_key_prefix",
  ADD CONSTRAINT "attachments_storage_key_prefix" CHECK (("storage_key" LIKE 'tenants/' || "tenant_id"::text || '/media/%' OR "storage_key" LIKE 'tenants/' || "tenant_id"::text || '/campaign/%') AND char_length("storage_key") <= 1024 AND position('..' IN "storage_key") = 0);
