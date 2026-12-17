-- S13-03a (erd.md §2.1, §13, §18; CLAUDE.md invariants 1, 7 and 8; tenant-data and db-migration
-- skills). Hand-written, no drizzle snapshot (no Drizzle schema), only a journal entry.
-- (a) customer_clinical_session_metrics: one encrypted metrics envelope per appointment (skin score,
--     pigment level), optimistic `version`. customer_clinical_visibility: per-item choice whether a
--     clinical note or photo is shown to the customer in the app; no row = internal. Both: FORCE RLS,
--     column grants for spa_app only (no DELETE; the item and appointment keys are never updated),
--     spa_gateway, spa_platform and spa_relay get nothing.
-- (b) Guards (SECURITY INVOKER, search_path pg_catalog): clinical_appointment_guard() (metrics and
--     photos: the appointment belongs to the customer or to a profile merged into it),
--     clinical_visibility_guard() (the note or photo exists and belongs to the customer or to a
--     profile merged into it), and clinical_consent_guard() (0051, REPLACED here) now also guards
--     metrics INSERT and UPDATE OF metrics_enc; a metrics UPDATE of a merged-away customer is
--     checked against the kept customer's lineage consent (original customer_id stays on the row).
--     Rolling back 0109 must restore the 0051 definition of clinical_consent_guard().
-- (c) customer_clinical_photos.appointment_id (nullable) with the tenant-leading composite FK to
--     appointments (the 0057 pattern: the owner's SELECT is revoked around the FK so validation does
--     not join FORCE RLS tables without a tenant) and a partial index. Every existing row is NULL.
-- (d) consents: kind gains 'portal_clinical_view', method gains 'customer_app'; recorded_by becomes
--     nullable and is NULL exactly for a customer_app row; portal_clinical_view is written only by
--     customer_app. clinical_consent_guard() reads kind = 'clinical_data' only, so an app consent
--     never lets staff write clinical data. No DO assert on consents (FORCE RLS, no tenant): the
--     ADD CONSTRAINT statements validate every row, and every existing row satisfies them
--     (method is never customer_app and recorded_by is never NULL).
-- Safe in the migrator's single transaction: new empty tables, no enum value. Brief ACCESS
-- EXCLUSIVE locks on consents and customer_clinical_photos (neither is a hot table) for the CHECK
-- scan and the FK validation.
-- Rollback (spa_migrator, one transaction; only while no customer_app consent row exists, else
-- delete nothing and keep the constraints): DROP TABLE customer_clinical_visibility,
-- customer_clinical_session_metrics; ALTER TABLE customer_clinical_photos DROP CONSTRAINT
-- customer_clinical_photos_appointment_fk, DROP COLUMN appointment_id (drops its trigger-free index
-- with it); DROP FUNCTION public.clinical_appointment_guard(), public.clinical_visibility_guard();
-- DROP TRIGGER appointment_guard ON customer_clinical_photos (before the function); ALTER TABLE
-- consents DROP CONSTRAINT consents_customer_app_recorder, DROP CONSTRAINT consents_portal_view_method,
-- DROP CONSTRAINT consents_kind, DROP CONSTRAINT consents_method, ADD CONSTRAINT consents_kind CHECK
-- (kind IN ('clinical_data')), ADD CONSTRAINT consents_method CHECK (method IN ('staff_attested',
-- 'customer_link','paper')), ALTER COLUMN recorded_by SET NOT NULL.
CREATE TABLE "customer_clinical_session_metrics" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"appointment_id" uuid NOT NULL,
	"metrics_enc" bytea NOT NULL,
	"key_version" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"recorded_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_clinical_session_metrics_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "customer_clinical_session_metrics_appointment_key" UNIQUE ("tenant_id", "appointment_id"),
	CONSTRAINT "customer_clinical_session_metrics_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_clinical_session_metrics_appointment_fk" FOREIGN KEY ("tenant_id", "appointment_id") REFERENCES "public"."appointments" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_clinical_session_metrics_recorded_by_fk" FOREIGN KEY ("tenant_id", "recorded_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_clinical_session_metrics_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_clinical_session_metrics_metrics_envelope" CHECK (octet_length("metrics_enc") BETWEEN 33 AND 16416),
	CONSTRAINT "customer_clinical_session_metrics_key_version_positive" CHECK ("key_version" >= 1),
	CONSTRAINT "customer_clinical_session_metrics_version_positive" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "customer_clinical_visibility" (
	"tenant_id" uuid NOT NULL,
	"item_kind" text NOT NULL,
	"item_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"visibility" text NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_clinical_visibility_pkey" PRIMARY KEY ("tenant_id", "item_kind", "item_id"),
	CONSTRAINT "customer_clinical_visibility_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_clinical_visibility_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_clinical_visibility_item_kind" CHECK ("item_kind" IN ('note', 'photo')),
	CONSTRAINT "customer_clinical_visibility_visibility" CHECK ("visibility" IN ('customer', 'internal'))
);
--> statement-breakpoint
CREATE INDEX "customer_clinical_session_metrics_customer_idx" ON "customer_clinical_session_metrics" USING btree ("tenant_id", "customer_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "customer_clinical_session_metrics_recorded_by_idx" ON "customer_clinical_session_metrics" USING btree ("tenant_id", "recorded_by");
--> statement-breakpoint
CREATE INDEX "customer_clinical_session_metrics_updated_by_idx" ON "customer_clinical_session_metrics" USING btree ("tenant_id", "updated_by");
--> statement-breakpoint
CREATE INDEX "customer_clinical_visibility_customer_idx" ON "customer_clinical_visibility" USING btree ("tenant_id", "customer_id");
--> statement-breakpoint
CREATE INDEX "customer_clinical_visibility_updated_by_idx" ON "customer_clinical_visibility" USING btree ("tenant_id", "updated_by");
--> statement-breakpoint
ALTER TABLE "customer_clinical_session_metrics" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_clinical_session_metrics" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_clinical_session_metrics" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_clinical_session_metrics" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_clinical_session_metrics" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "customer_id", "appointment_id", "metrics_enc", "key_version", "recorded_by", "updated_by") ON TABLE "customer_clinical_session_metrics" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("metrics_enc", "key_version", "version", "updated_by", "updated_at") ON TABLE "customer_clinical_session_metrics" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_clinical_session_metrics" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
ALTER TABLE "customer_clinical_visibility" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_clinical_visibility" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_clinical_visibility" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_clinical_visibility" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_clinical_visibility" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("tenant_id", "item_kind", "item_id", "customer_id", "visibility", "updated_by") ON TABLE "customer_clinical_visibility" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("visibility", "updated_by", "updated_at") ON TABLE "customer_clinical_visibility" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_clinical_visibility" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
-- The appointment must belong to the customer or to a customer merged into it. A missing
-- appointment is left to the foreign key; NEW.tenant_id, never the session setting.
CREATE FUNCTION public.clinical_appointment_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
	owner_id uuid;
BEGIN
	IF NEW.appointment_id IS NULL THEN RETURN NEW; END IF;
	SELECT a.customer_id INTO owner_id FROM public.appointments AS a
		WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.appointment_id;
	IF NOT FOUND THEN RETURN NEW; END IF;
	IF owner_id IS DISTINCT FROM NEW.customer_id AND NOT EXISTS (
		SELECT FROM public.customers AS c
			WHERE c.tenant_id = NEW.tenant_id AND c.id = owner_id AND c.merged_into_id = NEW.customer_id) THEN
		RAISE EXCEPTION '% appointment belongs to another customer', TG_TABLE_NAME USING ERRCODE = '23514';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.clinical_appointment_guard() FROM PUBLIC;
--> statement-breakpoint
-- The item must exist (23503) and belong to the same customer or to a customer merged into it
-- (one level, as clinical_appointment_guard) (23514); the kind is the CHECK's.
CREATE FUNCTION public.clinical_visibility_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
	owner_id uuid;
BEGIN
	IF NEW.item_kind = 'note' THEN
		SELECT n.customer_id INTO owner_id FROM public.customer_clinical_notes AS n
			WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.item_id;
	ELSIF NEW.item_kind = 'photo' THEN
		SELECT p.customer_id INTO owner_id FROM public.customer_clinical_photos AS p
			WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.item_id;
	ELSE
		RETURN NEW; -- an unknown kind is refused by the item_kind CHECK
	END IF;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'clinical visibility item does not exist' USING ERRCODE = '23503';
	END IF;
	IF owner_id IS DISTINCT FROM NEW.customer_id AND NOT EXISTS (
		SELECT FROM public.customers AS c
			WHERE c.tenant_id = NEW.tenant_id AND c.id = owner_id AND c.merged_into_id = NEW.customer_id) THEN
		RAISE EXCEPTION 'clinical visibility item belongs to another customer' USING ERRCODE = '23514';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.clinical_visibility_guard() FROM PUBLIC;
--> statement-breakpoint
-- clinical_consent_guard() is REPLACED here (same signature, SECURITY INVOKER, search_path
-- pg_catalog, owner spa_migrator, no EXECUTE for PUBLIC). Behaviour is unchanged for notes, photos,
-- profiles and for INSERT on metrics: a merged customer is refused (23514) and a customer needs the
-- latest clinical_data consent of its lineage granted. The one new case is UPDATE on
-- customer_clinical_session_metrics for a row whose customer was merged away: the row keeps the
-- original customer_id, so the guard checks the kept customer (one level: it must not be merged
-- itself, else fail closed) and the latest clinical_data consent of the kept lineage (kept + the
-- customers merged into it). Without it the metrics of a merged-away customer could never be
-- corrected (a replacement row hits the unique appointment key).
-- ROLLBACK of 0109 must restore the original clinical_consent_guard() body from migration 0051
-- (CREATE OR REPLACE with that definition) before the trigger consent_guard on the metrics table is
-- dropped with the table.
CREATE OR REPLACE FUNCTION "public"."clinical_consent_guard"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE parent uuid; kept_parent uuid; root uuid; latest text;
BEGIN
 SELECT c.merged_into_id INTO parent FROM "public"."customers" c
  WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.customer_id FOR SHARE;
 IF NOT FOUND THEN RETURN NEW; END IF;
 root := NEW.customer_id;
 IF parent IS NOT NULL THEN
  IF TG_TABLE_NAME = 'customer_clinical_session_metrics' AND TG_OP = 'UPDATE' THEN
   SELECT k.merged_into_id INTO kept_parent FROM "public"."customers" k
    WHERE k.tenant_id = NEW.tenant_id AND k.id = parent FOR SHARE;
   IF NOT FOUND OR kept_parent IS NOT NULL THEN
    RAISE EXCEPTION '% may not be written for a merged customer', TG_TABLE_NAME USING ERRCODE = '23514';
   END IF;
   root := parent;
  ELSE
   RAISE EXCEPTION '% may not be written for a merged customer', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
 END IF;
 SELECT k.status INTO latest FROM "public"."consents" k
  WHERE k.tenant_id = NEW.tenant_id AND k.kind = 'clinical_data'
   AND k.customer_id IN (SELECT root UNION ALL
    SELECT c.id FROM "public"."customers" c WHERE c.tenant_id = NEW.tenant_id AND c.merged_into_id = root)
  ORDER BY k.created_at DESC, k.id DESC LIMIT 1;
 IF latest IS DISTINCT FROM 'granted' THEN
  RAISE EXCEPTION '% needs a granted clinical_data consent', TG_TABLE_NAME USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."clinical_consent_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "appointment_guard" BEFORE INSERT ON "public"."customer_clinical_session_metrics" FOR EACH ROW EXECUTE FUNCTION public.clinical_appointment_guard();
--> statement-breakpoint
CREATE TRIGGER "consent_guard" BEFORE INSERT OR UPDATE OF "metrics_enc" ON "public"."customer_clinical_session_metrics" FOR EACH ROW EXECUTE FUNCTION public.clinical_consent_guard();
--> statement-breakpoint
CREATE TRIGGER "item_guard" BEFORE INSERT ON "public"."customer_clinical_visibility" FOR EACH ROW EXECUTE FUNCTION public.clinical_visibility_guard();
--> statement-breakpoint
ALTER TABLE "customer_clinical_photos" ADD COLUMN "appointment_id" uuid;
--> statement-breakpoint
REVOKE SELECT ON TABLE "customer_clinical_photos" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "customer_clinical_photos" ADD CONSTRAINT "customer_clinical_photos_appointment_fk" FOREIGN KEY ("tenant_id", "appointment_id") REFERENCES "public"."appointments" ("tenant_id", "id") ON DELETE RESTRICT;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_clinical_photos" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "customer_clinical_photos_appointment_idx" ON "customer_clinical_photos" USING btree ("tenant_id", "appointment_id") WHERE "appointment_id" IS NOT NULL;
--> statement-breakpoint
GRANT INSERT ("appointment_id") ON TABLE "customer_clinical_photos" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "appointment_guard" BEFORE INSERT ON "public"."customer_clinical_photos" FOR EACH ROW EXECUTE FUNCTION public.clinical_appointment_guard();
--> statement-breakpoint
ALTER TABLE "consents" DROP CONSTRAINT "consents_kind", ADD CONSTRAINT "consents_kind" CHECK ("kind" IN ('clinical_data', 'portal_clinical_view'));
--> statement-breakpoint
ALTER TABLE "consents" DROP CONSTRAINT "consents_method", ADD CONSTRAINT "consents_method" CHECK ("method" IN ('staff_attested', 'customer_link', 'paper', 'customer_app'));
--> statement-breakpoint
ALTER TABLE "consents" ALTER COLUMN "recorded_by" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "consents" ADD CONSTRAINT "consents_customer_app_recorder" CHECK (("method" = 'customer_app') = ("recorded_by" IS NULL));
--> statement-breakpoint
ALTER TABLE "consents" ADD CONSTRAINT "consents_portal_view_method" CHECK (("kind" = 'portal_clinical_view') = ("method" = 'customer_app'));
