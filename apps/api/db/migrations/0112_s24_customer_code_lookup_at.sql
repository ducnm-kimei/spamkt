-- S24-01 (erd.md §18; CLAUDE.md invariants 1 and 7; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot, only a journal entry.
-- customer_verification_codes.lookup_at: the moment a real Zalo findUser produced the row's
-- lookup_uid. Nullable, no default: counter codes and every row issued before 0112 stay NULL (never
-- reusable). Only a remote code may carry it, together with lookup_uid; it is never later than
-- created_at and never older than 90 days before it (a reused uid copies the original value, so
-- evidence never self-extends). spa_app gets SELECT and INSERT on the column only (no UPDATE, no
-- other role), and bindings_final now refuses any UPDATE of it.
-- Safe in the migrator's single transaction: nullable column without default (no rewrite), brief
-- ACCESS EXCLUSIVE lock; the CHECK scan is cheap (the table only holds short-lived proofs).
-- Rollback (spa_migrator, one transaction): ALTER TABLE customer_verification_codes DROP CONSTRAINT
-- customer_verification_codes_lookup_at_shape, DROP COLUMN lookup_at (drops its column grants);
-- DROP TRIGGER bindings_final ON public.customer_verification_codes; CREATE TRIGGER bindings_final
-- as in 0103 (without 'lookup_at').
ALTER TABLE "customer_verification_codes" ADD COLUMN "lookup_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "customer_verification_codes" ADD CONSTRAINT "customer_verification_codes_lookup_at_shape" CHECK (lookup_at IS NULL OR (source='remote' AND lookup_uid IS NOT NULL AND lookup_at<=created_at AND lookup_at>=created_at-interval '90 days'));
--> statement-breakpoint
GRANT SELECT (lookup_at), INSERT (lookup_at) ON TABLE "customer_verification_codes" TO spa_app;
--> statement-breakpoint
DROP TRIGGER "bindings_final" ON public.customer_verification_codes;
--> statement-breakpoint
CREATE TRIGGER "bindings_final" BEFORE UPDATE ON public.customer_verification_codes FOR EACH ROW EXECUTE FUNCTION public.refuse_column_change('id','tenant_id','phone_enc','phone_bidx','key_version','purpose','source','issued_by','sender_channel_account_id','lookup_uid','lookup_global_id','customer_account_id','customer_id','code_digest','digest_key_version','expires_at','resend_after','lookup_at','created_at');
