-- S6-04a; erd.md sections 2 and 16 (campaign_recipients); CLAUDE.md invariants 1 and 6.
-- One row per (campaign, customer): the state of that recipient (pending, queued, sent, failed,
-- skipped) and the reason code when skipped or failed (a code only, never free text). The account
-- is the campaign's (composite FK); the conversation, when set, belongs to the same account.
-- message_id has no FK: messages is partitioned (decision 43); message_sent_at pairs with it.
-- Only spa_app has access (SELECT, INSERT, UPDATE of state columns), under forced tenant RLS; no
-- DELETE, no grant to spa_platform, spa_gateway or spa_relay. TRUNCATE refused by trigger.
-- New empty table, FKs inside CREATE TABLE: safe in one transaction after 0068; locks: SHARE ROW
-- EXCLUSIVE on campaigns, customers, conversations for the FK creation only.
-- Rollback before any dependent migrations: BEGIN; DROP TABLE campaign_recipients; COMMIT;
CREATE TABLE "campaign_recipients" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"channel_account_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"conversation_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason_code" text,
	"message_id" uuid,
	"message_sent_at" timestamp with time zone,
	"queued_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_recipients_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "campaign_recipients_campaign_customer_key" UNIQUE ("tenant_id", "campaign_id", "customer_id"),
	CONSTRAINT "campaign_recipients_campaign_fk" FOREIGN KEY ("tenant_id", "campaign_id", "channel_account_id") REFERENCES "public"."campaigns" ("tenant_id", "id", "channel_account_id"),
	CONSTRAINT "campaign_recipients_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id"),
	CONSTRAINT "campaign_recipients_conversation_fk" FOREIGN KEY ("tenant_id", "conversation_id", "channel_account_id") REFERENCES "public"."conversations" ("tenant_id", "id", "channel_account_id"),
	CONSTRAINT "campaign_recipients_status" CHECK ("status" IN ('pending', 'queued', 'sent', 'failed', 'skipped')),
	CONSTRAINT "campaign_recipients_reason_code_format" CHECK ("reason_code" ~ '^[a-z][a-z0-9_]{0,39}$'),
	CONSTRAINT "campaign_recipients_conversation_required" CHECK ("status" = 'skipped' OR "conversation_id" IS NOT NULL),
	CONSTRAINT "campaign_recipients_reason_required" CHECK ("status" NOT IN ('skipped', 'failed') OR "reason_code" IS NOT NULL),
	CONSTRAINT "campaign_recipients_message_pair" CHECK (("message_id" IS NULL) = ("message_sent_at" IS NULL)),
	CONSTRAINT "campaign_recipients_queued_at" CHECK ("status" NOT IN ('queued', 'sent') OR "queued_at" IS NOT NULL),
	CONSTRAINT "campaign_recipients_decided_at" CHECK (("status" IN ('sent', 'failed', 'skipped')) = ("decided_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "campaign_recipients_campaign_status_idx" ON "campaign_recipients" USING btree ("tenant_id", "campaign_id", "status");
--> statement-breakpoint
CREATE INDEX "campaign_recipients_customer_queued_idx" ON "campaign_recipients" USING btree ("tenant_id", "customer_id", "queued_at") WHERE "status" IN ('queued', 'sent');
--> statement-breakpoint
CREATE INDEX "campaign_recipients_conversation_idx" ON "campaign_recipients" USING btree ("tenant_id", "conversation_id", "channel_account_id") WHERE "conversation_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "campaign_recipients_message_idx" ON "campaign_recipients" USING btree ("tenant_id", "message_id") WHERE "message_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "campaign_recipients" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "campaign_recipients" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "campaign_recipients" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "campaign_recipients" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "campaign_recipients" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("status", "reason_code", "message_id", "message_sent_at", "queued_at", "decided_at", "updated_at") ON TABLE "campaign_recipients" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."campaign_recipients" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
