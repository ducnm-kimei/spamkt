CREATE TABLE "rbac_revisions" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rbac_revisions_revision_positive" CHECK ("rbac_revisions"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "rbac_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "rbac_revisions" ADD CONSTRAINT "rbac_revisions_tenant_fk" FOREIGN KEY ("tenant_id","tenant_id") REFERENCES "public"."tenants"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "rbac_revisions" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);