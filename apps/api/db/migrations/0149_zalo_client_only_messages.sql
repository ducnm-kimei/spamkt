-- Phone sync (erd.md decision 110; CLAUDE.md invariants 1, 4). Hand-written, no schema snapshot.
-- A text typed on the spa's phone comes back from a phone sync without its global Zalo id, only with
-- its client id. Such an own message (`other_device`) may now be stored on the client id alone; it is
-- deduplicated by the existing message_keys kind `cli_msg_id` (one per conversation). A customer
-- message still always needs its Zalo id, and an own message needs at least one of the two.
-- RLS, policy, triggers and grants of messages and its partitions are unchanged.
-- Safe in the single migrate transaction: the new check only loosens the old one, so every existing row
-- passes; ADD CONSTRAINT scans the partitions under ACCESS EXCLUSIVE (tens of thousands of rows, well
-- under a second). Undo: only possible while no row relies on it (zalo_msg_id IS NULL AND origin =
-- 'other_device'); otherwise forward only.
ALTER TABLE "messages" DROP CONSTRAINT "messages_provider_has_zalo_id";
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_provider_has_zalo_id" CHECK (
	(origin <> 'customer' OR zalo_msg_id IS NOT NULL)
	AND (origin <> 'other_device' OR zalo_msg_id IS NOT NULL OR cli_msg_id IS NOT NULL)
);
