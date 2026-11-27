-- S7-03c; erd.md decisions 42, 43 and 46; CLAUDE.md invariants 1 and 6.
-- Hand-written, journal-only, no snapshot: finish the recipient key cutover after 0076
-- and the predicate-aware broadcast dispatcher. Drop only the legacy full unique;
-- the broadcast/step partial keys, FKs, CHECKs, RLS, ACL and historical rows are retained.
-- Safe in one migrate transaction: no data writes, backfill, enum changes or concurrent
-- indexes. DROP CONSTRAINT also drops only its own backing index. ALTER TABLE takes
-- ACCESS EXCLUSIVE on the small campaign_recipients table, held until commit.
-- The journal applies this once; an unexpected missing constraint fails closed on replay.
-- Rollback condition: every (tenant_id, campaign_id, customer_id) group across all tenants
-- must contain at most one recipient. Stop recipient writers before checking/rolling back.
-- Re-addition validates all historical rows under ACCESS EXCLUSIVE and must fail if any
-- duplicates exist; never delete recipient history to make rollback possible.
-- Rollback SQL, only when that condition holds (restore the old writer after commit):
-- BEGIN;
-- ALTER TABLE "campaign_recipients"
--   ADD CONSTRAINT "campaign_recipients_campaign_customer_key" UNIQUE ("tenant_id", "campaign_id", "customer_id");
-- COMMIT;
ALTER TABLE "campaign_recipients"
  DROP CONSTRAINT "campaign_recipients_campaign_customer_key";
