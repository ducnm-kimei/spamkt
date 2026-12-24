-- S28-02a: optional catalogue image key on services and products (portal image, same tenant-bound key rule as service_packages.image_key, migration 0111). Only ALTER ADD COLUMN, ADD CONSTRAINT and column GRANT: safe in the migrator's single transaction; the new column is NULL for every row, so the CHECK holds without a backfill. Rollback: ALTER TABLE "services" DROP COLUMN "image_key"; ALTER TABLE "products" DROP COLUMN "image_key" (drops the CHECK and the grant with it).
ALTER TABLE "services" ADD COLUMN "image_key" text;
--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_image_key_format" CHECK ("image_key" ~ ('^tenants/' || "tenant_id"::text || '/portal/[0-9a-f-]{36}\.(png|jpg|webp)$'));
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "image_key" text;
--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_image_key_format" CHECK ("image_key" ~ ('^tenants/' || "tenant_id"::text || '/portal/[0-9a-f-]{36}\.(png|jpg|webp)$'));
--> statement-breakpoint
GRANT UPDATE ("image_key") ON TABLE "services" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("image_key") ON TABLE "products" TO spa_app;
