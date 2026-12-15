-- S15-09a (ADR 0003 M14/M16; CLAUDE.md invariant 1): durable profile lookup and identity conflicts.
-- Hand-written, no snapshot (as 0092). Conflicts contain references and enums, never identity values.
-- Safe with all pending migrations in one transaction: new tables/indexes only, no enum changes or
-- backfill. Drizzle journals the migration exactly once; a failure rolls back the whole batch.
-- Rollback (spa_migrator, one transaction): DROP TABLE customer_identity_conflicts, zalo_profile_lookups;
CREATE TABLE "zalo_profile_lookups" (
	"tenant_id" uuid NOT NULL,
	"channel_account_id" uuid NOT NULL,
	"uid" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "zalo_profile_lookups_pkey" PRIMARY KEY ("tenant_id", "channel_account_id", "uid"),
	CONSTRAINT "zalo_profile_lookups_account_fk" FOREIGN KEY ("tenant_id", "channel_account_id") REFERENCES "public"."channel_accounts" ("tenant_id", "id"),
	CONSTRAINT "zalo_profile_lookups_uid_length" CHECK (char_length("uid") BETWEEN 1 AND 128),
	CONSTRAINT "zalo_profile_lookups_status" CHECK ("status" IN ('pending', 'done', 'missing', 'failed')),
	CONSTRAINT "zalo_profile_lookups_attempts" CHECK ("attempts" BETWEEN 0 AND 1000),
	CONSTRAINT "zalo_profile_lookups_last_error" CHECK ("last_error" IS NULL OR "last_error" ~ '^[a-z_]{1,40}$')
);
--> statement-breakpoint
CREATE INDEX "zalo_profile_lookups_due_idx" ON "zalo_profile_lookups" USING btree ("tenant_id", "next_attempt_at") WHERE "status" = 'pending';
--> statement-breakpoint
ALTER TABLE "zalo_profile_lookups" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "zalo_profile_lookups" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "zalo_profile_lookups" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "zalo_profile_lookups" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "zalo_profile_lookups" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("status", "attempts", "next_attempt_at", "last_error", "updated_at") ON TABLE "zalo_profile_lookups" TO spa_app;
--> statement-breakpoint
CREATE TABLE "customer_identity_conflicts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"customer_id" uuid NOT NULL,
	"other_customer_id" uuid NOT NULL,
	"channel_account_id" uuid,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	CONSTRAINT "customer_identity_conflicts_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "customer_identity_conflicts_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id"),
	CONSTRAINT "customer_identity_conflicts_other_customer_fk" FOREIGN KEY ("tenant_id", "other_customer_id") REFERENCES "public"."customers" ("tenant_id", "id"),
	CONSTRAINT "customer_identity_conflicts_account_fk" FOREIGN KEY ("tenant_id", "channel_account_id") REFERENCES "public"."channel_accounts" ("tenant_id", "id"),
	CONSTRAINT "customer_identity_conflicts_resolved_by_fk" FOREIGN KEY ("tenant_id", "resolved_by") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "customer_identity_conflicts_kind" CHECK ("kind" IN ('global_id', 'phone', 'uid')),
	CONSTRAINT "customer_identity_conflicts_status" CHECK ("status" IN ('open', 'resolved')),
	CONSTRAINT "customer_identity_conflicts_distinct" CHECK ("customer_id" <> "other_customer_id"),
	CONSTRAINT "customer_identity_conflicts_resolved_pair" CHECK (("status" = 'resolved') = ("resolved_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_identity_conflicts_open_key" ON "customer_identity_conflicts" USING btree ("tenant_id", "kind", "customer_id", "other_customer_id") WHERE "status" = 'open';
--> statement-breakpoint
CREATE INDEX "customer_identity_conflicts_other_customer_idx" ON "customer_identity_conflicts" USING btree ("tenant_id", "other_customer_id");
--> statement-breakpoint
ALTER TABLE "customer_identity_conflicts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_identity_conflicts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_identity_conflicts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_identity_conflicts" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "customer_identity_conflicts" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("status", "resolved_at", "resolved_by", "updated_at") ON TABLE "customer_identity_conflicts" TO spa_app;
