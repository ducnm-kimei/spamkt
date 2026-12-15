-- S11-02b; CLAUDE.md invariants 1, 7; erd.md §18: one-time customer proofs, no plaintext secrets.
-- Hand-written, no snapshot per phase contract. New empty tables/functions only; atomic RLS,
-- grants and guards, no backfill or nontransactional commands; safe in a pending migration batch.
-- Journal prevents reapplication. All bindings and expiry timestamps are immutable even to owner.
-- Rollback: DROP TABLE customer_verification_tickets; DROP TABLE customer_verification_codes;
-- DROP FUNCTION public.customer_proof_final(), public.customer_verification_codes_attempts(), public.refuse_recent_delete();
CREATE TABLE "customer_verification_codes" (
 "id" uuid PRIMARY KEY NOT NULL,
 "tenant_id" uuid NOT NULL,
 "phone_enc" bytea NOT NULL,
 "phone_bidx" bytea NOT NULL,
 "key_version" integer NOT NULL,
 "purpose" text NOT NULL,
 "source" text NOT NULL,
 "issued_by" uuid,
 "sender_channel_account_id" uuid,
 "lookup_uid" text,
 "lookup_global_id" text,
 "customer_account_id" uuid,
 "customer_id" uuid,
 "code_digest" bytea NOT NULL,
 "digest_key_version" integer NOT NULL,
 "expires_at" timestamptz NOT NULL,
 "resend_after" timestamptz NOT NULL,
 "failed_count" integer NOT NULL DEFAULT 0,
 "consumed_at" timestamptz,
 "invalidated_at" timestamptz,
 "created_at" timestamptz NOT NULL DEFAULT now(),
 "updated_at" timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT "customer_verification_codes_tenant_id_id_key" UNIQUE (tenant_id,id),
 CONSTRAINT "customer_verification_codes_proof_key" UNIQUE (tenant_id,id,purpose,phone_bidx),
 CONSTRAINT "customer_verification_codes_issued_by_fk" FOREIGN KEY (tenant_id,issued_by) REFERENCES public.users (tenant_id,id) ON DELETE RESTRICT,
 CONSTRAINT "customer_verification_codes_sender_fk" FOREIGN KEY (tenant_id,sender_channel_account_id) REFERENCES public.channel_accounts (tenant_id,id) ON DELETE RESTRICT,
 CONSTRAINT "customer_verification_codes_account_fk" FOREIGN KEY (tenant_id,customer_account_id) REFERENCES public.customer_accounts (tenant_id,id) ON DELETE RESTRICT,
 CONSTRAINT "customer_verification_codes_customer_fk" FOREIGN KEY (tenant_id,customer_id) REFERENCES public.customers (tenant_id,id) ON DELETE RESTRICT,
 CONSTRAINT "customer_verification_codes_phone_envelope" CHECK (octet_length(phone_enc) BETWEEN 33 AND 16416),
 CONSTRAINT "customer_verification_codes_phone_bidx_length" CHECK (octet_length(phone_bidx)=32),
 CONSTRAINT "customer_verification_codes_key_version_positive" CHECK (key_version>=1),
 CONSTRAINT "customer_verification_codes_purpose" CHECK (purpose IN ('register','reset')),
 CONSTRAINT "customer_verification_codes_source" CHECK (source IN ('remote','counter')),
 CONSTRAINT "customer_verification_codes_remote_shape" CHECK (source<>'remote' OR (sender_channel_account_id IS NOT NULL AND lookup_uid IS NOT NULL AND issued_by IS NULL)),
 CONSTRAINT "customer_verification_codes_counter_shape" CHECK (source<>'counter' OR (issued_by IS NOT NULL AND customer_id IS NOT NULL AND sender_channel_account_id IS NULL AND lookup_uid IS NULL AND lookup_global_id IS NULL)),
 CONSTRAINT "customer_verification_codes_reset_account" CHECK (purpose<>'reset' OR customer_account_id IS NOT NULL),
 CONSTRAINT "customer_verification_codes_code_digest_length" CHECK (octet_length(code_digest)=32),
 CONSTRAINT "customer_verification_codes_digest_key_version_positive" CHECK (digest_key_version>=1),
 CONSTRAINT "customer_verification_codes_lookup_uid_length" CHECK (char_length(lookup_uid) BETWEEN 1 AND 128),
 CONSTRAINT "customer_verification_codes_lookup_global_id_length" CHECK (char_length(lookup_global_id) BETWEEN 1 AND 128),
 CONSTRAINT "customer_verification_codes_lifetime" CHECK (expires_at>created_at AND expires_at<=created_at+CASE source WHEN 'remote' THEN interval '5 minutes' ELSE interval '15 minutes' END),
 CONSTRAINT "customer_verification_codes_resend_window" CHECK (resend_after BETWEEN created_at AND expires_at),
 CONSTRAINT "customer_verification_codes_failed_count_range" CHECK (failed_count BETWEEN 0 AND 5),
 CONSTRAINT "customer_verification_codes_failed_count_invalidates" CHECK (failed_count<5 OR invalidated_at IS NOT NULL),
 CONSTRAINT "customer_verification_codes_single_outcome" CHECK (consumed_at IS NULL OR invalidated_at IS NULL),
 CONSTRAINT "customer_verification_codes_consumed_in_time" CHECK (consumed_at<=expires_at),
 CONSTRAINT "customer_verification_codes_consumed_after_created" CHECK (consumed_at IS NULL OR consumed_at>=created_at),
 CONSTRAINT "customer_verification_codes_invalidated_after_created" CHECK (invalidated_at IS NULL OR invalidated_at>=created_at)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_verification_codes_live_key" ON "customer_verification_codes" (tenant_id,phone_bidx,purpose,source) WHERE consumed_at IS NULL AND invalidated_at IS NULL;
--> statement-breakpoint
CREATE INDEX "customer_verification_codes_phone_idx" ON "customer_verification_codes" (tenant_id,phone_bidx,purpose,created_at DESC);
--> statement-breakpoint
CREATE INDEX "customer_verification_codes_customer_idx" ON "customer_verification_codes" (tenant_id,customer_id) WHERE customer_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "customer_verification_tickets" (
 "id" uuid PRIMARY KEY NOT NULL,
 "tenant_id" uuid NOT NULL,
 "verification_code_id" uuid NOT NULL,
 "purpose" text NOT NULL,
 "phone_bidx" bytea NOT NULL,
 "token_digest" bytea NOT NULL,
 "expires_at" timestamptz NOT NULL,
 "consumed_at" timestamptz,
 "invalidated_at" timestamptz,
 "created_at" timestamptz NOT NULL DEFAULT now(),
 "updated_at" timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT "customer_verification_tickets_tenant_id_id_key" UNIQUE (tenant_id,id),
 CONSTRAINT "customer_verification_tickets_token_key" UNIQUE (tenant_id,token_digest),
 CONSTRAINT "customer_verification_tickets_code_key" UNIQUE (tenant_id,verification_code_id),
 CONSTRAINT "customer_verification_tickets_code_fk" FOREIGN KEY (tenant_id,verification_code_id,purpose,phone_bidx) REFERENCES public.customer_verification_codes (tenant_id,id,purpose,phone_bidx) ON DELETE RESTRICT,
 CONSTRAINT "customer_verification_tickets_token_digest_length" CHECK (octet_length(token_digest)=32),
 CONSTRAINT "customer_verification_tickets_lifetime" CHECK (expires_at>created_at AND expires_at<=created_at+interval '15 minutes'),
 CONSTRAINT "customer_verification_tickets_single_outcome" CHECK (consumed_at IS NULL OR invalidated_at IS NULL),
 CONSTRAINT "customer_verification_tickets_consumed_in_time" CHECK (consumed_at<=expires_at),
 CONSTRAINT "customer_verification_tickets_consumed_after_created" CHECK (consumed_at IS NULL OR consumed_at>=created_at),
 CONSTRAINT "customer_verification_tickets_invalidated_after_created" CHECK (invalidated_at IS NULL OR invalidated_at>=created_at)
);
--> statement-breakpoint
ALTER TABLE "customer_verification_codes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "customer_verification_codes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_verification_codes" AS PERMISSIVE FOR ALL TO public USING (tenant_id=current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id=current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_verification_tickets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "customer_verification_tickets" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_verification_tickets" AS PERMISSIVE FOR ALL TO public USING (tenant_id=current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id=current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_verification_codes", "customer_verification_tickets" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT DELETE ON TABLE "customer_verification_codes", "customer_verification_tickets" TO spa_app;
--> statement-breakpoint
GRANT SELECT (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,sender_channel_account_id,lookup_uid,lookup_global_id,customer_account_id,customer_id,code_digest,digest_key_version,expires_at,resend_after,failed_count,consumed_at,invalidated_at,created_at,updated_at),
 INSERT (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,sender_channel_account_id,lookup_uid,lookup_global_id,customer_account_id,customer_id,code_digest,digest_key_version,expires_at,resend_after),
 UPDATE (failed_count,consumed_at,invalidated_at,updated_at) ON TABLE "customer_verification_codes" TO spa_app;
--> statement-breakpoint
GRANT SELECT (id,tenant_id,verification_code_id,purpose,phone_bidx,token_digest,expires_at,consumed_at,invalidated_at,created_at,updated_at),
 INSERT (id,tenant_id,verification_code_id,purpose,phone_bidx,token_digest,expires_at),
 UPDATE (consumed_at,invalidated_at,updated_at) ON TABLE "customer_verification_tickets" TO spa_app;
--> statement-breakpoint
CREATE FUNCTION public.customer_proof_final() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF (OLD.consumed_at IS NOT NULL OR OLD.invalidated_at IS NOT NULL) AND
  (to_jsonb(NEW)-'updated_at') IS DISTINCT FROM (to_jsonb(OLD)-'updated_at') THEN
  RAISE EXCEPTION 'customer proof outcome is final' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.customer_proof_final() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.customer_verification_codes_attempts() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.failed_count<OLD.failed_count THEN
  RAISE EXCEPTION 'customer proof failed count cannot decrease' USING ERRCODE='23514';
 END IF;
 IF NEW.failed_count>=5 THEN NEW.invalidated_at:=COALESCE(NEW.invalidated_at,now()); END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.customer_verification_codes_attempts() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.refuse_recent_delete() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
 old_row jsonb:=to_jsonb(OLD); col text; ended timestamptz;
BEGIN
 IF TG_NARGS=0 THEN RAISE EXCEPTION 'retention guard requires column arguments' USING ERRCODE='22023'; END IF;
 FOREACH col IN ARRAY TG_ARGV LOOP
  IF NOT old_row ? col THEN RAISE EXCEPTION 'retention guard column does not exist' USING ERRCODE='42703'; END IF;
  ended:=LEAST(ended,(old_row->>col)::timestamptz);
 END LOOP;
 IF ended IS NULL OR ended>now()-interval '30 days' THEN
  RAISE EXCEPTION 'customer proof must be retained for 30 days' USING ERRCODE='42501';
 END IF;
 RETURN OLD;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.refuse_recent_delete() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "attempts" BEFORE UPDATE ON public.customer_verification_codes FOR EACH ROW EXECUTE FUNCTION public.customer_verification_codes_attempts();
--> statement-breakpoint
CREATE TRIGGER "bindings_final" BEFORE UPDATE ON public.customer_verification_codes FOR EACH ROW EXECUTE FUNCTION public.refuse_column_change('id','tenant_id','phone_enc','phone_bidx','key_version','purpose','source','issued_by','sender_channel_account_id','lookup_uid','lookup_global_id','customer_account_id','customer_id','code_digest','digest_key_version','expires_at','resend_after','created_at');
--> statement-breakpoint
CREATE TRIGGER "proof_final" BEFORE UPDATE ON public.customer_verification_codes FOR EACH ROW EXECUTE FUNCTION public.customer_proof_final();
--> statement-breakpoint
CREATE TRIGGER "bindings_final" BEFORE UPDATE ON public.customer_verification_tickets FOR EACH ROW EXECUTE FUNCTION public.refuse_column_change('id','tenant_id','verification_code_id','purpose','phone_bidx','token_digest','expires_at','created_at');
--> statement-breakpoint
CREATE TRIGGER "proof_final" BEFORE UPDATE ON public.customer_verification_tickets FOR EACH ROW EXECUTE FUNCTION public.customer_proof_final();
--> statement-breakpoint
CREATE TRIGGER "delete_guard" BEFORE DELETE ON public.customer_verification_codes FOR EACH ROW EXECUTE FUNCTION public.refuse_recent_delete('consumed_at','invalidated_at','expires_at');
--> statement-breakpoint
CREATE TRIGGER "delete_guard" BEFORE DELETE ON public.customer_verification_tickets FOR EACH ROW EXECUTE FUNCTION public.refuse_recent_delete('consumed_at','invalidated_at','expires_at');
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON public.customer_verification_codes FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON public.customer_verification_tickets FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
