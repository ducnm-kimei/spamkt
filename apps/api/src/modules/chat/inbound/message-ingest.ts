import { v7 as uuidv7 } from 'uuid';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import {
  clientOnlyEventId,
  E164_PHONE_PATTERN,
  isPlatformBlockedGlobalId,
  normalizeZaloDisplayName,
} from '@spamkt/shared';
import type { Tx } from '../../../platform/db/index.js';
import { enqueue } from '../../../platform/queue/index.js';
import type { IngestHandlers } from '../../channel/inbound/ingest.js';
import {
  contentKindOf,
  linkUrlOf,
  messageTime,
  nextConversation,
  previewOf,
} from './conversation-state.js';
import {
  claimCliKey,
  findByKey,
  findMessage,
  setProviderIds,
  claimProviderKey,
  hasOwnMessage,
  insertMessage,
} from './message.repository.js';
import { createIngestLogger } from '../../channel/inbound/core-consumer.js';
import { handleOwnEcho, logEcho } from './echo-merge.js';
import { clearPreviewIfLast } from './thread.repository.js';
import { sql } from 'drizzle-orm';
import { applyConversation, findOrCreateCustomer, lockConversation } from './thread.repository.js';
import { applySlaMessage } from '../sla/sla.repository.js';
import { isBlockedThread } from '../../channel/blocked-contacts.js';
import { markProfileLookup } from '../../customer/zalo-profile-link.js';
import { saveProfileAvatarSource } from '../../channel/channel-avatar.js';
import { promoteZaloSyncSource } from '../../customer/customer-source.js';

export const createProfileLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<'zalo_profile.link', { outcome: string }>(level, destination, {
    service: 'zalo-profile',
    messages: ['zalo_profile.link'],
    fields: { outcome: { oneOf: ['done', 'missing', 'pending'] } },
  });

export function createMessageHandler(
  logger = createIngestLogger('info'),
  deps: {
    phoneIndex?: (tx: Tx, tenantId: string, e164: string) => Promise<Buffer>;
    profileLogger?: ReturnType<typeof createProfileLogger>;
    saveAvatar?: typeof saveProfileAvatarSource;
  } = {},
): NonNullable<IngestHandlers['message']> {
  const profileLogger = deps.profileLogger ?? createProfileLogger('info');
  const saveAvatar = deps.saveAvatar ?? saveProfileAvatarSource;
  return async (tx, account, input, _record, hint) => {
    let event = input;
    // A text typed on the phone that a sync returned without its Zalo id: known by its client id in
    // its conversation. The event id is ours, so it never becomes a `zalo_msg_id` or a key.
    const clientOnly =
      event.direction === 'outbound' &&
      event.cliMsgId !== null &&
      event.externalEventId === clientOnlyEventId(event.threadId, event.cliMsgId);
    if (clientOnly && event.direction === 'outbound')
      event = { ...event, origin: 'other_device', externalMessageId: null };
    if (event.origin === 'staff' || event.origin === 'campaign') {
      if (await handleOwnEcho(tx, account, event, logger)) return;
      event = { ...event, origin: 'other_device', externalMessageId: null };
    }
    if (event.origin === 'other_device' && event.cliMsgId !== null) {
      const conversations = await tx.execute<{ id: string }>(sql`SELECT id FROM conversations
      WHERE channel_account_id = ${account.id} AND thread_type = ${event.threadType} AND thread_id = ${event.threadId}`);
      const conversationId = conversations.rows[0]?.id;
      const key =
        conversationId &&
        (await findByKey(tx, account.id, 'cli_msg_id', event.cliMsgId, conversationId));
      if (clientOnly && conversationId && key && 'messageId' in key) {
        const owner = await findMessage(tx, { id: key.messageId, sentAt: key.sentAt });
        // Already in the chat. A client id is a sender's clock in ms, so someone else's message of
        // the thread may hold the key: then only the row itself tells.
        if (
          owner.origin !== 'customer' ||
          (await hasOwnMessage(tx, conversationId, event.cliMsgId))
        )
          return;
      } else if (key && 'messageId' in key) {
        const canonical = await findMessage(tx, { id: key.messageId, sentAt: key.sentAt });
        if (
          (canonical.origin === 'staff' ||
            canonical.origin === 'campaign' ||
            canonical.origin === 'system' ||
            // Stored from a phone sync without its Zalo id, which is here now.
            (canonical.origin === 'other_device' && canonical.zaloMsgId === null)) &&
          (canonical.zaloMsgId === null || canonical.zaloMsgId === event.externalEventId)
        ) {
          const claimed = await claimProviderKey(tx, account.id, event.externalEventId, canonical);
          if (claimed.claimed && claimed.pendingRecallAt !== null) {
            await tx.execute(sql`UPDATE messages SET recalled_at = ${claimed.pendingRecallAt}, updated_at = now()
            WHERE id = ${canonical.id} AND sent_at = ${canonical.sentAt} AND recalled_at IS NULL`);
            await clearPreviewIfLast(tx, canonical.conversationId, canonical.id);
          }
          const owner = claimed.claimed
            ? null
            : await findByKey(tx, account.id, 'zalo_msg_id', event.externalEventId, null);
          if (
            !claimed.claimed &&
            (!owner ||
              !('messageId' in owner) ||
              owner.messageId !== canonical.id ||
              Date.parse(owner.sentAt) !== Date.parse(canonical.sentAt))
          )
            return;
          if (
            (await setProviderIds(tx, canonical, {
              zaloMsgId: event.externalEventId,
              cliMsgId: event.cliMsgId,
              providerTs: event.ts,
            })) === 'conflict'
          )
            logEcho(logger, account, 'PROVIDER_ID_CONFLICT');
          return;
        }
      }
    }
    if (event.threadType === 'group') {
      // S15-15e: an excluded group creates no new messages or conversations; raw kept and own
      // echoes above are still matched/claimed (invariant 4)
      const excluded = await tx.execute(sql`SELECT 1 FROM channel_contacts
        WHERE channel_account_id = ${account.id} AND kind = 'group'
          AND external_id = ${event.threadId} AND excluded_at IS NOT NULL`);
      if (excluded.rows.length) return;
    }
    // The profile that came with a stranger's first message already tells who it is.
    const blockedProfile =
      hint?.reply?.status === 'found' && isPlatformBlockedGlobalId(hint.reply.globalId);
    if (
      event.threadType === 'user' &&
      (blockedProfile || (await isBlockedThread(tx, account.id, event.threadId)))
    ) {
      // Platform block (a Zalo system account): no customer, conversation or message is created;
      // the raw event stays in channel_events_raw (invariant 4) and own echoes above still match.
      return;
    }
    // A card Zalo made by itself: nobody wrote it, so no conversation opens or moves up, nothing is
    // unread and no reply is awaited. The raw event stays, as above.
    if (event.automatic === true && event.threadType === 'user') return;
    const { sentAt, outOfWindow } = messageTime(event.ts, event.receivedAt);
    const id = uuidv7();
    const claim = clientOnly
      ? ({ claimed: true, pendingRecallAt: null } as const)
      : await claimProviderKey(tx, account.id, event.externalEventId, { id, sentAt });
    if (!claim.claimed) return;
    const known =
      event.threadType === 'user' &&
      (
        await tx.execute(sql`
      SELECT 1 FROM customer_identities WHERE kind = 'zalo_uid'
        AND channel_account_id = ${account.id} AND value = ${event.threadId}`)
      ).rows.length > 0;
    // Take the lookup lock before cgid/customer locks, matching the sweep's apply transaction
    // (ADR 0003 M17). S15-14c: a known UID without a lookup row (contact from before S15-09) is
    // looked up once; pending/done/recent missing rows send nothing per message.
    const lookup = known
      ? (
          await tx.execute<{ retry: boolean }>(sql`
      SELECT (status = 'failed' OR (status = 'missing' AND updated_at < now() - interval '7 days')
        -- A stranger of the contact sweep waiting for a slot far ahead; a claim lasts 200 s at most.
        OR (status = 'pending' AND attempts = 0 AND next_attempt_at > now() + interval '5 minutes')) AS retry
      FROM zalo_profile_lookups WHERE channel_account_id = ${account.id} AND uid = ${event.threadId}
      FOR UPDATE`)
        ).rows[0]
      : undefined;
    const retryLookup = known && (lookup === undefined || lookup.retry);
    let reply = hint?.reply;
    let hintFailed =
      reply?.status === 'found' && reply.phone !== null && !E164_PHONE_PATTERN.test(reply.phone);
    let customerId: string | null = null;
    if (event.threadType === 'user') {
      const profileName =
        !hintFailed && reply?.status === 'found'
          ? normalizeZaloDisplayName(reply.displayName)
          : null;
      const name = event.origin === 'customer' ? (event.senderName ?? profileName) : null;
      const found = reply?.status === 'found' ? reply : null;
      const phone = found?.phone && deps.phoneIndex ? found.phone : null;
      const globalId = found?.globalId ?? null;
      if (!hintFailed && event.origin === 'customer' && (phone || globalId)) {
        await tx.execute(sql`SAVEPOINT profile_hint`);
        try {
          const phoneHint =
            phone && deps.phoneIndex
              ? { phone, bidx: await deps.phoneIndex(tx, event.tenantId, phone) }
              : null;
          customerId = await findOrCreateCustomer(
            tx,
            account,
            event.threadId,
            name,
            phoneHint,
            globalId,
          );
          await tx.execute(sql`RELEASE SAVEPOINT profile_hint`);
        } catch {
          // Never lose the message: drop the hint (phone and g) and fall back to a provisional
          // profile with a pending lookup.
          await tx.execute(sql`ROLLBACK TO SAVEPOINT profile_hint`);
          await tx.execute(sql`RELEASE SAVEPOINT profile_hint`);
          customerId = null;
          hintFailed = true;
        }
      }
      customerId ??= await findOrCreateCustomer(tx, account, event.threadId, name);
      // S15-22b: a friend-list (zalo_sync) customer who writes first becomes a 'zalo' customer.
      if (event.origin === 'customer' && customerId) {
        await promoteZaloSyncSource(tx, customerId, 'zalo');
      }
    }
    if (event.threadType === 'user' && (!known || hintFailed || retryLookup)) {
      if (hintFailed || retryLookup) reply = undefined;
      // S15-14 (A17): done only once the globalId is known; a phone alone is not done.
      const status =
        reply?.status === 'found'
          ? reply.globalId
            ? 'done'
            : 'missing'
          : reply?.status === 'missing'
            ? 'missing'
            : 'pending';
      await markProfileLookup(tx, {
        accountId: account.id,
        uid: event.threadId,
        status,
        ...(retryLookup ? { attempts: 0 } : {}),
      });
      profileLogger.info('zalo_profile.link', { outcome: status });
    }
    // S26-01c: best-effort avatar source from the inline hint, last lock taken. Uses the original
    // hint (not `reply`, cleared on hintFailed/retryLookup). It never affects the message.
    const hintReply = hint?.reply;
    if (
      event.threadType === 'user' &&
      event.origin === 'customer' &&
      hintReply?.status === 'found' &&
      hintReply.avatarUrl
    ) {
      try {
        await saveAvatar(tx, {
          accountId: account.id,
          uid: event.threadId,
          avatarUrl: hintReply.avatarUrl,
        });
      } catch {
        // Swallow only: SQL failures are recovered by the helper's own savepoint.
      }
    }
    const contentKind = contentKindOf(event.msgType);
    const linkUrl = contentKind === 'link' ? linkUrlOf(event.attachment?.href) : null;
    // A link shows its page title, or the address when the preview has none.
    const shown = contentKind === 'link' ? (event.text ?? linkUrl) : event.text;
    const msg = {
      id,
      sentAt,
      origin: event.origin,
      direction: event.direction,
      preview:
        claim.pendingRecallAt === null && (contentKind === 'text' || contentKind === 'link')
          ? previewOf(shown)
          : null,
    };
    const conversation = await lockConversation(
      tx,
      account,
      event.threadType,
      event.threadId,
      customerId,
      nextConversation(null, msg)!,
    );
    await insertMessage(tx, {
      ...event,
      id,
      sentAt,
      conversationId: conversation.id,
      channelAccountId: account.id,
      contentKind,
      linkUrl,
      zaloMsgId: clientOnly ? null : event.externalEventId,
      providerTs: event.ts,
      recalledAt: claim.pendingRecallAt,
    });
    // S3-15d2 (US-PUSH-03,05; brainstorm §3.7; invariant 4): same transaction;
    // WSM lesson 3: catch-up messages never create push jobs.
    if (
      event.origin === 'customer' &&
      event.delivery === 'live' &&
      event.threadType === 'user' &&
      claim.pendingRecallAt === null
    )
      await enqueue(tx, {
        tenantId: event.tenantId,
        type: 'push.deliver',
        version: 1,
        data: { messageId: id },
      });
    if (event.cliMsgId !== null)
      await claimCliKey(tx, account.id, conversation.id, event.cliMsgId, { id, sentAt });
    if (!conversation.created && !outOfWindow)
      await applyConversation(tx, conversation.id, nextConversation(conversation, msg));
    // S3-16b (US-INB-14/15; brainstorm §3.2; invariant 4): same transaction, conversation row
    // still locked; an error rolls the message back and the ingest retries. A message recalled
    // before it arrived starts no wait.
    if (event.threadType === 'user' && !outOfWindow && claim.pendingRecallAt === null)
      await applySlaMessage(tx, {
        conversationId: conversation.id,
        messageId: id,
        sentAt,
        origin: event.origin,
        delivery: event.delivery,
        responderUserId: null,
      });
  };
}
export const messageHandler = createMessageHandler();
