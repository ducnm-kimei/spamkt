-- S12-03a; CLAUDE.md invariants 1, 2, 7; erd.md §18: a customer's Web Push device, bound to one customer session.
-- Hand-written, no snapshot per phase contract. New empty table with atomic RLS/grants/triggers; safe in
-- one pending-migration transaction. Journal prevents reapplication; no backfill, no enum changes.
-- Endpoint and keys are envelope-encrypted (_enc) and looked up by endpoint_bidx only; never in logs, audit or DTOs.
-- Rollback: DROP TABLE public.customer_push_subscriptions;
CREATE TABLE "customer_push_subscriptions" (
 "id" uuid PRIMARY KEY NOT NULL,
 "tenant_id" uuid NOT NULL,
 "customer_account_id" uuid NOT NULL,
 "customer_session_id" uuid NOT NULL,
 "endpoint_enc" bytea NOT NULL,
 "p256dh_enc" bytea NOT NULL,
 "auth_enc" bytea NOT NULL,
 "key_version" integer NOT NULL,
 "endpoint_bidx" bytea NOT NULL,
 "last_seen_at" timestamptz NOT NULL DEFAULT now(),
 "created_at" timestamptz NOT NULL DEFAULT now(),
 "updated_at" timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT "customer_push_subscriptions_tenant_id_id_key" UNIQUE (tenant_id,id),
 CONSTRAINT "customer_push_subscriptions_endpoint_key" UNIQUE (tenant_id,endpoint_bidx),
 CONSTRAINT "customer_push_subscriptions_session_fk" FOREIGN KEY (tenant_id,customer_session_id,customer_account_id) REFERENCES public.customer_sessions (tenant_id,id,customer_account_id) ON DELETE CASCADE,
 CONSTRAINT "customer_push_subscriptions_account_fk" FOREIGN KEY (tenant_id,customer_account_id) REFERENCES public.customer_accounts (tenant_id,id) ON DELETE RESTRICT,
 CONSTRAINT "customer_push_subscriptions_endpoint_envelope" CHECK (octet_length(endpoint_enc) BETWEEN 33 AND 16416),
 CONSTRAINT "customer_push_subscriptions_p256dh_envelope" CHECK (octet_length(p256dh_enc) BETWEEN 33 AND 16416),
 CONSTRAINT "customer_push_subscriptions_auth_envelope" CHECK (octet_length(auth_enc) BETWEEN 33 AND 16416),
 CONSTRAINT "customer_push_subscriptions_endpoint_bidx_length" CHECK (octet_length(endpoint_bidx)=32),
 CONSTRAINT "customer_push_subscriptions_key_version_positive" CHECK (key_version>=1)
);
--> statement-breakpoint
CREATE INDEX "customer_push_subscriptions_session_idx" ON "customer_push_subscriptions" (tenant_id,customer_session_id);
--> statement-breakpoint
CREATE INDEX "customer_push_subscriptions_account_idx" ON "customer_push_subscriptions" (tenant_id,customer_account_id);
--> statement-breakpoint
ALTER TABLE "customer_push_subscriptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "customer_push_subscriptions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_push_subscriptions" AS PERMISSIVE FOR ALL TO public USING (tenant_id=current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id=current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_push_subscriptions" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT DELETE ON TABLE "customer_push_subscriptions" TO spa_app;
--> statement-breakpoint
GRANT SELECT (id,tenant_id,customer_account_id,customer_session_id,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx,last_seen_at,created_at,updated_at),
 INSERT (id,tenant_id,customer_account_id,customer_session_id,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx,last_seen_at),
 UPDATE (endpoint_enc,p256dh_enc,auth_enc,endpoint_bidx,key_version,last_seen_at,updated_at) ON TABLE "customer_push_subscriptions" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "keys_final" BEFORE UPDATE ON public.customer_push_subscriptions FOR EACH ROW EXECUTE FUNCTION public.refuse_column_change('id','tenant_id','customer_account_id','customer_session_id','created_at');
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON public.customer_push_subscriptions FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
