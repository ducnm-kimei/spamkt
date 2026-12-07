-- S10-03a; CLAUDE.md invariant 1; erd.md decision 70: explicit portal publication.
-- Hand-written migration, no snapshot, as required by the phase's schema contract.
-- New empty tables, inline tenant-leading FKs and atomic RLS/grants are safe in a pending batch.
-- Migration journal prevents reapplication; no data backfill or nontransactional operation.
-- Rollback: DROP TABLE portal_services, portal_branches, portal_settings;
CREATE TABLE "portal_settings" (
 "tenant_id" uuid PRIMARY KEY NOT NULL,
 "enabled" boolean NOT NULL DEFAULT false,
 "display_name" text NOT NULL,
 "intro" text,
 "primary_color" text NOT NULL DEFAULT '#b6457f',
 "logo_key" text,
 "cover_key" text,
 "show_prices" boolean NOT NULL DEFAULT false,
 "sender_channel_account_id" uuid,
 "visit_reminder_text" text,
 "consent_text_version" text,
 "terms_version" text,
 "clinical_default_photos_visible" boolean NOT NULL DEFAULT true,
 "clinical_default_notes_visible" boolean NOT NULL DEFAULT false,
 "version" integer NOT NULL DEFAULT 1,
 "updated_by" uuid NOT NULL,
 "created_at" timestamptz NOT NULL DEFAULT now(),
 "updated_at" timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT "portal_settings_sender_fk" FOREIGN KEY ("tenant_id", "sender_channel_account_id") REFERENCES "public"."channel_accounts" ("tenant_id", "id") ON DELETE RESTRICT,
 CONSTRAINT "portal_settings_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
 CONSTRAINT "portal_settings_display_name_length" CHECK (char_length(display_name) BETWEEN 1 AND 80),
 CONSTRAINT "portal_settings_intro_length" CHECK (char_length(intro) <= 1000),
 CONSTRAINT "portal_settings_primary_color_format" CHECK (primary_color ~ '^#[0-9a-f]{6}$'),
 CONSTRAINT "portal_settings_logo_key_prefix" CHECK (logo_key ~ ('^tenants/' || tenant_id::text || '/portal/[0-9a-f-]{36}\.(png|jpg|webp)$')),
 CONSTRAINT "portal_settings_cover_key_prefix" CHECK (cover_key ~ ('^tenants/' || tenant_id::text || '/portal/[0-9a-f-]{36}\.(png|jpg|webp)$')),
 CONSTRAINT "portal_settings_visit_reminder_length" CHECK (char_length(visit_reminder_text) <= 300),
 CONSTRAINT "portal_settings_consent_text_version_length" CHECK (char_length(consent_text_version) BETWEEN 1 AND 50),
 CONSTRAINT "portal_settings_terms_version_length" CHECK (char_length(terms_version) BETWEEN 1 AND 50)
);
--> statement-breakpoint
ALTER TABLE "portal_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal_settings" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "portal_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "portal_settings" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT (tenant_id, enabled, display_name, intro, primary_color, logo_key, cover_key, show_prices, sender_channel_account_id, visit_reminder_text, consent_text_version, terms_version, clinical_default_photos_visible, clinical_default_notes_visible, version, updated_by, created_at, updated_at),
 INSERT (tenant_id, enabled, display_name, intro, primary_color, logo_key, cover_key, show_prices, sender_channel_account_id, visit_reminder_text, consent_text_version, terms_version, clinical_default_photos_visible, clinical_default_notes_visible, version, updated_by, created_at, updated_at),
 UPDATE (enabled, display_name, intro, primary_color, logo_key, cover_key, show_prices, sender_channel_account_id, visit_reminder_text, consent_text_version, terms_version, clinical_default_photos_visible, clinical_default_notes_visible, version, updated_by, updated_at)
 ON TABLE "portal_settings" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."portal_settings" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "portal_branches" (
 "tenant_id" uuid NOT NULL,
 "branch_id" uuid NOT NULL,
 "published" boolean NOT NULL DEFAULT false,
 "public_phone_e164" text,
 "zalo_url" text,
 "sort_order" integer NOT NULL DEFAULT 0,
 "version" integer NOT NULL DEFAULT 1,
 "updated_by" uuid NOT NULL,
 "created_at" timestamptz NOT NULL DEFAULT now(),
 "updated_at" timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT "portal_branches_pkey" PRIMARY KEY ("tenant_id", "branch_id"),
 CONSTRAINT "portal_branches_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id") ON DELETE RESTRICT,
 CONSTRAINT "portal_branches_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
 CONSTRAINT "portal_branches_phone_e164_format" CHECK (public_phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
 CONSTRAINT "portal_branches_zalo_url_format" CHECK (zalo_url ~ '^https://zalo\.me/[^[:space:]]+$' AND char_length(zalo_url) <= 200)
);
--> statement-breakpoint
ALTER TABLE "portal_branches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal_branches" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "portal_branches" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "portal_branches" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT (tenant_id, branch_id, published, public_phone_e164, zalo_url, sort_order, version, updated_by, created_at, updated_at),
 INSERT (tenant_id, branch_id, published, public_phone_e164, zalo_url, sort_order, version, updated_by, created_at, updated_at),
 UPDATE (published, public_phone_e164, zalo_url, sort_order, version, updated_by, updated_at)
 ON TABLE "portal_branches" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."portal_branches" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "portal_services" (
 "tenant_id" uuid NOT NULL,
 "service_id" uuid NOT NULL,
 "published" boolean NOT NULL DEFAULT false,
 "public_description" text,
 "sort_order" integer NOT NULL DEFAULT 0,
 "version" integer NOT NULL DEFAULT 1,
 "updated_by" uuid NOT NULL,
 "created_at" timestamptz NOT NULL DEFAULT now(),
 "updated_at" timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT "portal_services_pkey" PRIMARY KEY ("tenant_id", "service_id"),
 CONSTRAINT "portal_services_service_fk" FOREIGN KEY ("tenant_id", "service_id") REFERENCES "public"."services" ("tenant_id", "id") ON DELETE RESTRICT,
 CONSTRAINT "portal_services_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
 CONSTRAINT "portal_services_public_description_length" CHECK (char_length(public_description) <= 1000)
);
--> statement-breakpoint
ALTER TABLE "portal_services" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal_services" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "portal_services" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "portal_services" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT (tenant_id, service_id, published, public_description, sort_order, version, updated_by, created_at, updated_at),
 INSERT (tenant_id, service_id, published, public_description, sort_order, version, updated_by, created_at, updated_at),
 UPDATE (published, public_description, sort_order, version, updated_by, updated_at)
 ON TABLE "portal_services" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."portal_services" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
