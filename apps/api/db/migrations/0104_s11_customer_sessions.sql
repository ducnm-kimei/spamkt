-- S11-02c; CLAUDE.md invariants 1, 7; erd.md §18: absolute customer sessions, digest only.
-- Hand-written, no snapshot per phase contract. New empty table, first-revocation clock guard,
-- atomic RLS/grants and a text CHECK superset; safe in one pending-migration transaction.
-- Journal prevents reapplication; no backfill or enum changes. First revocation uses DB now().
-- Rollback: DROP TABLE public.customer_sessions;
-- DROP FUNCTION public.customer_sessions_revoked_at();
-- Restore the old customers_source CHECK only when no tenant has customer_app rows (check
-- under each tenant context with FORCE RLS); otherwise retain the superset until those rows
-- are handled by an approved follow-up. Do not bypass or modify customers_source_guard.
-- ALTER TABLE customers DROP CONSTRAINT customers_source;
-- ALTER TABLE customers ADD CONSTRAINT customers_source CHECK (source IN ('zalo','manual','booking','import','zalo_sync'));
CREATE TABLE "customer_sessions" (
 "id" uuid PRIMARY KEY NOT NULL,
 "tenant_id" uuid NOT NULL,
 "customer_account_id" uuid NOT NULL,
 "token_digest" bytea NOT NULL,
 "expires_at" timestamptz NOT NULL,
 "last_seen_at" timestamptz,
 "revoked_at" timestamptz,
 "revoke_reason" text,
 "created_at" timestamptz NOT NULL DEFAULT now(),
 "updated_at" timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT "customer_sessions_tenant_id_id_key" UNIQUE (tenant_id,id),
 CONSTRAINT "customer_sessions_token_key" UNIQUE (tenant_id,token_digest),
 CONSTRAINT "customer_sessions_account_key" UNIQUE (tenant_id,id,customer_account_id),
 CONSTRAINT "customer_sessions_account_fk" FOREIGN KEY (tenant_id,customer_account_id) REFERENCES public.customer_accounts (tenant_id,id) ON DELETE RESTRICT,
 CONSTRAINT "customer_sessions_token_digest_length" CHECK (octet_length(token_digest)=32),
 CONSTRAINT "customer_sessions_lifetime" CHECK (expires_at=created_at+interval '90 days'),
 CONSTRAINT "customer_sessions_revocation_pair" CHECK ((revoked_at IS NULL)=(revoke_reason IS NULL)),
 CONSTRAINT "customer_sessions_revoked_after_created" CHECK (revoked_at IS NULL OR revoked_at>=created_at),
 CONSTRAINT "customer_sessions_revoke_reason" CHECK (revoke_reason IN ('logout','staff','password_reset','merged','tenant_cutoff'))
);
--> statement-breakpoint
CREATE INDEX "customer_sessions_live_idx" ON "customer_sessions" (tenant_id,customer_account_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
ALTER TABLE "customer_sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "customer_sessions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_sessions" AS PERMISSIVE FOR ALL TO public USING (tenant_id=current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id=current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_sessions" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT DELETE ON TABLE "customer_sessions" TO spa_app;
--> statement-breakpoint
GRANT SELECT (id,tenant_id,customer_account_id,token_digest,expires_at,last_seen_at,revoked_at,revoke_reason,created_at,updated_at),
 INSERT (id,tenant_id,customer_account_id,token_digest,expires_at),
 UPDATE (last_seen_at,revoked_at,revoke_reason,updated_at) ON TABLE "customer_sessions" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "keys_final" BEFORE UPDATE ON public.customer_sessions FOR EACH ROW EXECUTE FUNCTION public.refuse_column_change('id','tenant_id','customer_account_id','token_digest','expires_at','created_at');
--> statement-breakpoint
CREATE TRIGGER "revocation_final" BEFORE UPDATE OF revoked_at,revoke_reason ON public.customer_sessions FOR EACH ROW EXECUTE FUNCTION public.keep_once_set('revoked_at','revoke_reason');
--> statement-breakpoint
CREATE FUNCTION public.customer_sessions_revoked_at() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
  NEW.revoked_at := now();
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.customer_sessions_revoked_at() FROM PUBLIC;
--> statement-breakpoint
-- Alphabetical order: revocation_final preserves an existing marker before stamp handles a first one.
CREATE TRIGGER "revocation_stamp" BEFORE UPDATE OF revoked_at,revoke_reason ON public.customer_sessions FOR EACH ROW EXECUTE FUNCTION public.customer_sessions_revoked_at();
--> statement-breakpoint
CREATE TRIGGER "delete_guard" BEFORE DELETE ON public.customer_sessions FOR EACH ROW EXECUTE FUNCTION public.refuse_recent_delete('revoked_at','expires_at');
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON public.customer_sessions FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
--> statement-breakpoint
ALTER TABLE "customers" DROP CONSTRAINT "customers_source";
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_source" CHECK ("source" IN ('zalo','manual','booking','import','zalo_sync','customer_app'));
