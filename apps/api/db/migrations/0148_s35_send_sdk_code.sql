-- S35-02 (erd.md messages; CLAUDE.md invariants 1, 7). Hand-written, no schema snapshot.
-- Keeps the numeric error code the Zalo SDK gave for the last failed send of a message, to tell the
-- causes behind send_error `unknown`/`temporary` apart. A number only, never the SDK's error text.
-- The raw value never goes into a chat DTO, an event, a push or the audit log; authorized campaign
-- reports do return aggregate counts grouped by code (`sdk_216`).
-- RLS, policy and table grants of messages and its partitions are unchanged; the column recurses to
-- every partition, and only spa_app gets UPDATE on it (as for send_error in 0035).
-- Safe in the single migrate transaction: a nullable column without a default (catalog only, no
-- rewrite, no scan). No backfill: older failures have no recorded code. Forward only.
ALTER TABLE "messages" ADD COLUMN "send_sdk_code" integer;
--> statement-breakpoint
GRANT UPDATE ("send_sdk_code") ON TABLE "messages" TO spa_app;
