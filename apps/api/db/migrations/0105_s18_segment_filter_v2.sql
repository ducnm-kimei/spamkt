-- S18-06a; erd.md sections 2.3 and 16 (segments.filter, campaigns.filter_snapshot). Hand-written, no snapshot.
-- Segment filter v2 (includeCustomerIds, excludeCustomerIds, onlyIncluded; up to 200 + 200 customer ids)
-- needs more room than v1, so both JSON size CHECKs go from 8192 to 32768 bytes. Constraint names and
-- the object-type check stay the same. No data change: every existing row (v1, at most 8192) still passes.
-- Forward-only: lowering the limit back to 8192 fails once a larger row exists.
-- Rollback while no row is larger than 8192: repeat the four statements below with 8192.
ALTER TABLE "segments" DROP CONSTRAINT "segments_filter";--> statement-breakpoint
ALTER TABLE "segments" ADD CONSTRAINT "segments_filter" CHECK (jsonb_typeof("filter") = 'object' AND octet_length("filter"::text) <= 32768);--> statement-breakpoint
ALTER TABLE "campaigns" DROP CONSTRAINT "campaigns_filter_snapshot";--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_filter_snapshot" CHECK (jsonb_typeof("filter_snapshot") = 'object' AND octet_length("filter_snapshot"::text) <= 32768);
