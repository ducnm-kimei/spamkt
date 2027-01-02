-- S36-05a (erd.md §2.8 / §21 and decision 114; CLAUDE.md invariant 1; tenant-data and db-migration
-- skills): storage of the call queue. Hand-written, no drizzle snapshot, only a journal entry.
-- (a) calls.ringing_at: when the call started ringing (null while it waits). No backfill and no CHECK
--     tying it to the status: rows from before this migration have null, and the code reads
--     COALESCE(ringing_at, created_at).
-- (b) calls_callback_idx: the pending callbacks of a branch (status 'callback', not closed yet).
-- (c) call_duty: one row per staff member, on duty while on_until > now(). FORCE RLS with
--     tenant_isolation, composite foreign key to users, column grants for spa_app only: no DELETE, no
--     TRUNCATE; tenant_id and user_id never change and created_at is server-stamped. spa_platform,
--     spa_gateway and spa_relay get nothing.
-- Safe in one transaction (no CONCURRENTLY, no enum): a nullable column without default (no table
--     rewrite), an ordinary index on a small table and a new empty table.
-- Replay: the journal applies this file once; a failure rolls the whole run back, so it starts again
--     from a clean state.
-- Rollback (spa_migrator, one transaction): DROP TABLE "call_duty"; DROP INDEX "calls_callback_idx";
--     ALTER TABLE "calls" DROP COLUMN "ringing_at";
ALTER TABLE "calls" ADD COLUMN "ringing_at" timestamp with time zone;
--> statement-breakpoint
GRANT INSERT ("ringing_at") ON TABLE "calls" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("ringing_at") ON TABLE "calls" TO spa_app;
--> statement-breakpoint
CREATE INDEX "calls_callback_idx" ON "calls" USING btree ("tenant_id","branch_id","created_at") WHERE "status" = 'callback' AND "ended_at" IS NULL;
--> statement-breakpoint
CREATE TABLE "call_duty" (
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"on_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "call_duty_pkey" PRIMARY KEY("tenant_id","user_id"),
	CONSTRAINT "call_duty_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "call_duty" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "call_duty" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "call_duty" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "call_duty" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "call_duty" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("tenant_id", "user_id", "on_until") ON TABLE "call_duty" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("on_until", "updated_at") ON TABLE "call_duty" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."call_duty" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
