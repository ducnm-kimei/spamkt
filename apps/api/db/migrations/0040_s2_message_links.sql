-- S2-21c; erd.md §2.1; US-INB-03; CLAUDE.md invariants 1, 4, 7. Hand-written, no schema snapshot.
-- Link previews (zca `chat.recommended`) become content kind `link` instead of `unsupported`, and
-- the shared page's address is kept in messages.link_url (http(s) only, at most 2000 characters).
-- It is message content, not a media source: no attachment row, nothing downloaded, never
-- updated (spa_app keeps table-level SELECT/INSERT; no column UPDATE grant is added). RLS, policy
-- and grants of messages and its partitions are unchanged; both statements recurse to every
-- partition (inherited, non-local constraints, as tenant_partitions_ensure requires).
-- Safe in the single migrate transaction: a nullable column without a default (catalog only) and
-- two CHECKs validated by one scan of the (young) partitions under ACCESS EXCLUSIVE.
-- Rollback (one transaction, as spa_migrator, only while no row has content_kind 'link'):
-- BEGIN; ALTER TABLE "messages" DROP CONSTRAINT "messages_link_url"; ALTER TABLE "messages" DROP COLUMN "link_url";
-- ALTER TABLE "messages" DROP CONSTRAINT "messages_content_kind", ADD CONSTRAINT "messages_content_kind"
--  CHECK (content_kind IN ('text', 'sticker', 'photo', 'video', 'file', 'voice', 'unsupported')); COMMIT;
ALTER TABLE "messages" DROP CONSTRAINT "messages_content_kind",
 ADD CONSTRAINT "messages_content_kind" CHECK (content_kind IN ('text', 'sticker', 'photo', 'video', 'file', 'voice', 'link', 'unsupported')),
 ADD COLUMN "link_url" text,
 ADD CONSTRAINT "messages_link_url" CHECK (link_url IS NULL OR (content_kind = 'link' AND char_length(link_url) BETWEEN 1 AND 2000 AND link_url ~* '^https?://'));
--> statement-breakpoint
SELECT "tenant_partitions_ensure"('public.messages');
