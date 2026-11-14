-- S4-02b; erd.md §2.2, §7 decision 34, §14; CLAUDE.md invariant 1; tenant-data and
-- db-migration skills. Hand-written, no snapshot (as 0030-0053).
-- Performers per branch (the doctor flag; the anti-overlap lock point of S4-03) and their
-- skills. spa_app only: branch_performers SELECT, INSERT, UPDATE of is_doctor, status,
-- updated_at (no DELETE: set inactive); staff_skills SELECT, INSERT, DELETE (no UPDATE). No right
-- for spa_platform, spa_gateway or spa_relay; no SECURITY DEFINER, no RLS exception.
-- Doctor-only rule (23514, PERFORMER_NOT_QUALIFIED): a service with requires_doctor takes skills
-- of is_doctor performers only. Three SECURITY INVOKER triggers keep it under concurrency; locks
-- are always taken services first, then branch_performers (no deadlock between them):
--  staff_skills.doctor_only (INSERT) reads the service, then the performer, both FOR SHARE (the
--   FK only takes KEY SHARE, which does not conflict with the flag updates below);
--  branch_performers.doctor_flag (is_doctor true -> false) locks its own row FOR NO KEY UPDATE
--   first, so a later statement sees any skill committed meanwhile, then checks;
--  services.doctor_flag (requires_doctor false -> true) locks its own row, then the performers
--   holding the service FOR SHARE (waits for a concurrent is_doctor lowering), then checks.
-- At READ COMMITTED each statement after a lock wait sees the committed rows. The functions use
-- NEW/OLD.tenant_id, never app.tenant_id; the caller's RLS still applies. FOR SHARE / FOR NO KEY
-- UPDATE need UPDATE on a column: spa_app has it on services and branch_performers (as 0051).
-- Safe in one transaction: only new tables, indexes, functions, triggers and GRANTs.
-- Rollback: BEGIN; DROP TRIGGER "doctor_flag" ON "services"; DROP TABLE "staff_skills";
-- DROP TABLE "branch_performers"; DROP FUNCTION "public"."staff_skills_doctor_only"();
-- DROP FUNCTION "public"."branch_performers_doctor_flag"(); DROP FUNCTION
-- "public"."services_doctor_flag"(); COMMIT; (no other table references them yet).
CREATE TABLE "branch_performers" (
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"is_doctor" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branch_performers_pkey" PRIMARY KEY("tenant_id","branch_id","user_id"),
	CONSTRAINT "branch_performers_status" CHECK ("status" IN ('active','inactive')),
	CONSTRAINT "branch_performers_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id"),
	CONSTRAINT "branch_performers_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "branch_performers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "branch_performers_user_idx" ON "branch_performers" USING btree ("tenant_id", "user_id");
--> statement-breakpoint
CREATE TABLE "staff_skills" (
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staff_skills_pkey" PRIMARY KEY("tenant_id","branch_id","user_id","service_id"),
	CONSTRAINT "staff_skills_performer_fk" FOREIGN KEY ("tenant_id","branch_id","user_id") REFERENCES "public"."branch_performers"("tenant_id","branch_id","user_id"),
	CONSTRAINT "staff_skills_service_fk" FOREIGN KEY ("tenant_id","service_id") REFERENCES "public"."services"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "staff_skills" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "staff_skills_service_idx" ON "staff_skills" USING btree ("tenant_id", "service_id");
--> statement-breakpoint
-- ===== Doctor-only triggers. A missing service or performer is left to the FK (23503).
CREATE FUNCTION "public"."staff_skills_doctor_only"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE need boolean; doctor boolean;
BEGIN
 SELECT s.requires_doctor INTO need FROM "public"."services" s
  WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.service_id FOR SHARE;
 SELECT p.is_doctor INTO doctor FROM "public"."branch_performers" p
  WHERE p.tenant_id = NEW.tenant_id AND p.branch_id = NEW.branch_id AND p.user_id = NEW.user_id
  FOR SHARE;
 IF need AND doctor IS FALSE THEN
  RAISE EXCEPTION 'PERFORMER_NOT_QUALIFIED: the service requires a doctor' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."staff_skills_doctor_only"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "doctor_only" BEFORE INSERT ON "public"."staff_skills" FOR EACH ROW EXECUTE FUNCTION "public"."staff_skills_doctor_only"();
--> statement-breakpoint
CREATE FUNCTION "public"."branch_performers_doctor_flag"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 IF OLD.is_doctor AND NOT NEW.is_doctor THEN
  PERFORM 1 FROM "public"."branch_performers" p
   WHERE p.tenant_id = OLD.tenant_id AND p.branch_id = OLD.branch_id AND p.user_id = OLD.user_id
   FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM "public"."staff_skills" k
   JOIN "public"."services" s ON s.tenant_id = k.tenant_id AND s.id = k.service_id
   WHERE k.tenant_id = OLD.tenant_id AND k.branch_id = OLD.branch_id AND k.user_id = OLD.user_id
    AND s.requires_doctor) THEN
   RAISE EXCEPTION 'PERFORMER_NOT_QUALIFIED: the performer holds a doctor-only service' USING ERRCODE = '23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."branch_performers_doctor_flag"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "doctor_flag" BEFORE UPDATE OF "is_doctor" ON "public"."branch_performers" FOR EACH ROW EXECUTE FUNCTION "public"."branch_performers_doctor_flag"();
--> statement-breakpoint
CREATE FUNCTION "public"."services_doctor_flag"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 IF NOT OLD.requires_doctor AND NEW.requires_doctor THEN
  PERFORM 1 FROM "public"."services" s WHERE s.tenant_id = OLD.tenant_id AND s.id = OLD.id
   FOR NO KEY UPDATE;
  PERFORM 1 FROM "public"."branch_performers" p
   JOIN "public"."staff_skills" k ON k.tenant_id = p.tenant_id AND k.branch_id = p.branch_id
    AND k.user_id = p.user_id
   WHERE k.tenant_id = OLD.tenant_id AND k.service_id = OLD.id
   ORDER BY p.user_id, p.branch_id
   FOR SHARE OF p;
  IF EXISTS (SELECT 1 FROM "public"."staff_skills" k
   JOIN "public"."branch_performers" p ON p.tenant_id = k.tenant_id AND p.branch_id = k.branch_id
    AND p.user_id = k.user_id
   WHERE k.tenant_id = OLD.tenant_id AND k.service_id = OLD.id AND NOT p.is_doctor) THEN
   RAISE EXCEPTION 'PERFORMER_NOT_QUALIFIED: a non-doctor holds the service' USING ERRCODE = '23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."services_doctor_flag"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "doctor_flag" BEFORE UPDATE OF "requires_doctor" ON "public"."services" FOR EACH ROW EXECUTE FUNCTION "public"."services_doctor_flag"();
--> statement-breakpoint
-- ===== RLS, grants (erd.md §2.2), TRUNCATE guard. FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "branch_performers" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "branch_performers" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "branch_performers" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "branch_performers" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("is_doctor", "status", "updated_at") ON TABLE "branch_performers" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."branch_performers" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "staff_skills" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "staff_skills" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "staff_skills" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "staff_skills" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."staff_skills" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
