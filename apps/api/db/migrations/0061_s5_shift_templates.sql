-- S5-02a; erd.md sections 2.2 and 15; CLAUDE.md invariant 1. Hand-written, no snapshot.
-- Branch shift templates and their non-overlapping local-time segments. spa_app can insert
-- and archive templates, update their metadata, and replace segments using DELETE + INSERT.
-- No grants for spa_platform, spa_gateway or spa_relay; no RLS exception or SECURITY DEFINER.
-- Safe in one transaction: only new tables, indexes, functions, triggers and grants.
-- Rollback (before later migrations reference these tables): BEGIN;
-- DROP TABLE public.shift_template_segments; DROP TABLE public.shift_templates;
-- DROP FUNCTION public.shift_template_segments_no_overlap(); COMMIT;
CREATE TABLE "shift_templates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shift_templates_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "shift_templates_tenant_id_id_branch_id_key" UNIQUE ("tenant_id", "id", "branch_id"),
	CONSTRAINT "shift_templates_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id"),
	CONSTRAINT "shift_templates_name_length" CHECK (char_length("name") BETWEEN 1 AND 60),
	CONSTRAINT "shift_templates_status" CHECK ("status" IN ('active','archived')),
	CONSTRAINT "shift_templates_version_positive" CHECK ("version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "shift_templates" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "shift_templates_branch_idx" ON "shift_templates" USING btree ("tenant_id", "branch_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "shift_templates_active_name_key" ON "shift_templates" USING btree ("tenant_id", "branch_id", lower("name")) WHERE "status" = 'active';
--> statement-breakpoint
CREATE TABLE "shift_template_segments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"template_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"starts_local" time NOT NULL,
	"ends_local" time NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shift_template_segments_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "shift_template_segments_template_fk" FOREIGN KEY ("tenant_id", "template_id", "branch_id") REFERENCES "public"."shift_templates" ("tenant_id", "id", "branch_id"),
	CONSTRAINT "shift_template_segments_position_key" UNIQUE ("tenant_id", "template_id", "position"),
	CONSTRAINT "shift_template_segments_position_positive" CHECK ("position" >= 1),
	CONSTRAINT "shift_template_segments_range" CHECK ("starts_local" < "ends_local"),
	CONSTRAINT "shift_template_segments_ends_before_midnight" CHECK ("ends_local" < time '24:00'),
	CONSTRAINT "shift_template_segments_starts_step" CHECK (extract(second FROM "starts_local") = 0 AND extract(minute FROM "starts_local")::int % 5 = 0),
	CONSTRAINT "shift_template_segments_ends_step" CHECK (extract(second FROM "ends_local") = 0 AND extract(minute FROM "ends_local")::int % 5 = 0)
);
--> statement-breakpoint
ALTER TABLE "shift_template_segments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "shift_template_segments_template_idx" ON "shift_template_segments" USING btree ("tenant_id", "template_id", "branch_id");
--> statement-breakpoint
-- Lock the parent before checking; at READ COMMITTED the next statement sees segments
-- committed by a writer that held the lock. The caller's RLS still applies.
CREATE FUNCTION "public"."shift_template_segments_no_overlap"() RETURNS trigger
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
 PERFORM 1 FROM public.shift_templates t
  WHERE (t.tenant_id, t.id) = (NEW.tenant_id, NEW.template_id) FOR NO KEY UPDATE;
 IF NOT FOUND THEN
  RETURN NEW; -- Leave missing parents to the foreign key.
 END IF;
 IF EXISTS (
  SELECT 1 FROM public.shift_template_segments s
   WHERE (s.tenant_id, s.template_id) = (NEW.tenant_id, NEW.template_id)
    AND s.id <> NEW.id AND s.starts_local < NEW.ends_local AND s.ends_local > NEW.starts_local
 ) THEN
  RAISE EXCEPTION 'shift template segments of one template may not overlap' USING ERRCODE = '23P01';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."shift_template_segments_no_overlap"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "no_overlap" BEFORE INSERT OR UPDATE OF "starts_local", "ends_local" ON "public"."shift_template_segments" FOR EACH ROW EXECUTE FUNCTION "public"."shift_template_segments_no_overlap"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "shift_templates" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "shift_templates" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "shift_templates" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "shift_templates" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("name", "status", "version", "updated_at") ON TABLE "shift_templates" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."shift_templates" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "shift_template_segments" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "shift_template_segments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "shift_template_segments" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "shift_template_segments" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."shift_template_segments" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
