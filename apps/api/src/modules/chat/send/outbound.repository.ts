// S2-14a; US-INB-06; CLAUDE.md invariants 1, 2, 6, 7. Inside the caller's withTenant (RLS): a staff
// message is written `queued` with its idempotency key, the conversation state and the
// `message.send` job (outbox) in ONE transaction; nothing here reaches Redis or the gateway.
// Scope of a new message (S3-06a; US-INB-09; permissions.md §7.1 items 2b-2d): chat.send, OR an
// unassigned user thread of a branch the sender's queue reach covers; the first sender into the
// queue becomes the customer's `sale` in the same transaction (assignee-writes.ts). Retry keeps
// chat.send alone. The same 404 for missing, out of scope or another tenant's. Explicit columns
// only; the job carries ids, never the text.
import {
  CHAT_SEND_ERROR_CODES,
  type InboxMessage,
  MAX_SEND_ATTEMPTS,
  needsReconnect,
  RETRYABLE_SEND_ERRORS,
} from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { conversations } from '../../../db/schema/index.js';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { enqueue, verifyAccount } from '../../../platform/queue/index.js';
import {
  conversationNotBlockedSql,
  isBlockedConversation,
} from '../../channel/blocked-contacts.js';
import { accountBelongsToTenant } from '../../channel/channel-account.repository.js';
import { accountBranchIdsSql } from '../../channel/channel-health.repository.js';
import type { AuditWriter } from '../../audit/audit-writer.js';
import { type ScopeAccess, scopedNotFound, scopedWhere } from '../../rbac/scope-sql.js';
import { autoAssignFirstReply, lockCustomer } from '../assignees/assignee-writes.js';
import {
  MESSAGE_RECEIVED_EVENT,
  MESSAGE_STATUS_CHANGED_EVENT,
  writeChatEvent,
} from '../chat-events.js';
import {
  CONVERSATION_VIEW,
  queueCovers,
  type SendAccess,
  sendScopeWhere,
  unassignedUserThread,
} from '../conversation-scope.js';
import { nextConversation, previewOf } from '../inbound/conversation-state.js';
import { findByKey } from '../inbound/message.repository.js';
import { applyConversation, lockConversationState } from '../inbound/thread.repository.js';
import { listAttachments } from '../message-page.repository.js';
import { applySlaMessage } from '../sla/sla.repository.js';

const conflict = (code: keyof typeof CHAT_SEND_ERROR_CODES) =>
  new AppException(409, CHAT_SEND_ERROR_CODES[code]);
const isUuid = (value: string) => z.uuid().safeParse(value).success;
/** The send job of a message: ids only, never the text (staff chat runs first). */
const sendJob = (
  tenantId: string,
  messageId: string,
  priority: 'manual' | 'reminder' = 'manual',
) => ({
  tenantId,
  type: 'message.send' as const,
  version: 1,
  data: { messageId, priority },
});
type RetryText =
  'sentAt' | 'conversationId' | 'accountId' | 'origin' | 'lifecycle' | 'sessionState';
type RetryRow = Record<RetryText, string> & {
  sendStatus: string | null;
  sendError: string | null;
  sendAttempts: number;
  statusReason: string | null;
  undelivered: boolean;
};

type LoadedRow = Omit<InboxMessage, 'sentBy' | 'attachments'> & {
  conversationId: string;
  sentByUserId: string | null;
  sentByName: string | null;
  rawText: string | null;
};

/** The InboxMessage fields of one message (the mapping of message-page.repository.ts). */
export async function loadMessage(tx: Tx, id: string, sentAt: string) {
  const { rows } = await tx.execute<LoadedRow>(sql`SELECT m.id::text AS "id",
      to_char(m.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "sentAt",
      m.direction, m.origin, m.content_kind AS "contentKind",
      CASE WHEN m.recalled_at IS NULL THEN m.text END AS "text",
      (m.recalled_at IS NOT NULL) AS "recalled", m.send_status AS "sendStatus",
      -- A queued row's 'unknown' is the send processor's in-flight marker, not a result yet.
      CASE WHEN m.send_status = 'queued' AND m.send_error = 'unknown' THEN NULL
        ELSE m.send_error END AS "sendError",
      m.external_message_id::text AS "externalMessageId",
      m.sent_by_user_id::text AS "sentByUserId", u.full_name AS "sentByName",
      m.sender_name AS "senderName", m.conversation_id::text AS "conversationId",
      m.text AS "rawText"
    FROM messages m
    LEFT JOIN users u ON u.tenant_id = m.tenant_id AND u.id = m.sent_by_user_id
    WHERE m.id = ${id}::uuid AND m.sent_at = ${sentAt}::timestamptz`);
  const row = rows[0];
  if (row === undefined) return undefined;
  const { conversationId, sentByUserId, sentByName, rawText, ...fields } = row;
  const sentBy = sentByName === null ? null : { id: sentByUserId!, name: sentByName };
  const recalled = Boolean(fields.recalled);
  const message: InboxMessage = { ...fields, recalled, sentBy, attachments: [] };
  const attachmentRows = await listAttachments(tx, [id]);
  return { message, conversationId, sentByUserId, rawText, attachmentRows };
}

/** One message as the inbox shows it, plus what the idempotency check compares. */
export type OutboundRow = NonNullable<Awaited<ReturnType<typeof loadMessage>>>;
type InputKey = 'tenantId' | 'userId' | 'conversationId' | 'externalMessageId' | 'text';
export type QueueOutboundInput = Readonly<Record<InputKey, string>>;
export type OutboundImageAttachment = {
  readonly id: string;
  readonly storageKey: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly width: number | null;
  readonly height: number | null;
};
export type QueueOutboundImageInput = {
  readonly tenantId: string;
  readonly userId: string;
  readonly conversationId: string;
  readonly externalMessageId: string;
  readonly messageId: string;
  readonly sentAt: string;
  readonly attachment: OutboundImageAttachment;
};
type OutboundPayload =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'image';
      readonly messageId: string;
      readonly sentAt: string;
      readonly attachment: OutboundImageAttachment;
    };
export type { SendAccess };

type ReplayMatch = (row: OutboundRow) => boolean;
type ReplayCheck = { kind: 'none' } | { kind: 'replay'; row: OutboundRow } | { kind: 'conflict' };

/** Checks the idempotency key against an existing row: same conversation, sender and payload. */
async function replayCheck(
  tx: Tx,
  accountId: string,
  conversationId: string,
  userId: string,
  key: string,
  matches: ReplayMatch,
): Promise<ReplayCheck> {
  const existing = await findByKey(tx, accountId, 'external_message_id', key, null);
  if (existing === null) return { kind: 'none' };
  if ('placeholder' in existing) return { kind: 'conflict' };
  const row = await loadMessage(tx, existing.messageId, existing.sentAt);
  return row !== undefined &&
    row.conversationId === conversationId &&
    row.sentByUserId === userId &&
    matches(row)
    ? { kind: 'replay', row }
    : { kind: 'conflict' };
}

/** The stored message of `key` when it is exactly the caller's own replay (same conversation,
 * sender and payload); otherwise undefined (the caller answers 404: no key or message is revealed). */
async function ownReplay(
  tx: Tx,
  conversationId: string,
  userId: string,
  key: string,
  matches: ReplayMatch,
): Promise<OutboundRow | undefined> {
  const { rows } = await tx.execute<{ accountId: string }>(sql`SELECT
      channel_account_id::text AS "accountId" FROM conversations WHERE id = ${conversationId}`);
  const accountId = rows[0]?.accountId;
  if (accountId === undefined) return undefined;
  const check = await replayCheck(tx, accountId, conversationId, userId, key, matches);
  return check.kind === 'replay' ? check.row : undefined;
}

type SendConversation = {
  accountId: string;
  lifecycle: string;
  sessionState: string;
  statusReason: string | null;
  customerId: string | null;
  branchIds: string[];
  threadType: string;
  inQueue: boolean;
};

/** The scope is checked ONCE, here, without a lock (permissions.md §7.1 item 2d: a request that
 * passed it and then loses the self-assignment race still sends). `conversations` unaliased: the
 * scope predicates name its columns. The account row is deliberately NOT locked (ingest locks the
 * account, then the conversation: a lock here would invert that order and delay raw ingest). A
 * removal committing after this read is left to the relay, which refuses the job of a removed
 * account. */
async function findSendConversation(
  tx: Tx,
  access: SendAccess,
  conversationId: string,
): Promise<SendConversation | undefined> {
  const found = await tx.execute<SendConversation>(sql`SELECT
      conversations.channel_account_id::text AS "accountId", ca.lifecycle,
      ca.session_state AS "sessionState", ca.status_reason AS "statusReason",
      conversations.customer_id::text AS "customerId",
      ${accountBranchIdsSql(conversations.channelAccountId)} AS "branchIds",
      conversations.thread_type AS "threadType",
      ${unassignedUserThread} AS "inQueue"
    FROM conversations JOIN channel_accounts ca
      ON ca.tenant_id = conversations.tenant_id AND ca.id = conversations.channel_account_id
    WHERE ${eq(conversations.id, conversationId)} AND ${sendScopeWhere(access)}`);
  return found.rows[0];
}

/** A new staff message only: a replay of a stored one is answered before this check. System and
 * campaign messages do not pass here. */
export function assertCanSend(account: {
  lifecycle: string;
  sessionState: string;
  statusReason: string | null;
}): void {
  if (account.lifecycle === 'removed') throw conflict('CHANNEL_ACCOUNT_REMOVED');
  if (needsReconnect(account.sessionState, account.statusReason))
    throw conflict('CHANNEL_ACCOUNT_DISCONNECTED');
}

type ImageFingerprint = Pick<
  OutboundImageAttachment,
  'mimeType' | 'sizeBytes' | 'width' | 'height'
>;
/** Same image = same metadata stored on the attachment (uploads with one key must not replay a
 * different picture silently); text compares its whole body. */
const imageReplayMatch =
  (expected: ImageFingerprint): ReplayMatch =>
  (row) => {
    const attachment = row.attachmentRows[0];
    return (
      row.message.contentKind === 'photo' &&
      row.rawText === null &&
      attachment !== undefined &&
      attachment.kind === 'photo' &&
      attachment.status === 'stored' &&
      attachment.mimeType === expected.mimeType &&
      attachment.sizeBytes === expected.sizeBytes &&
      attachment.width === expected.width &&
      attachment.height === expected.height
    );
  };

/** Preflight of an image upload: returns an existing replay (no new object needed) or verifies
 * that the caller may queue a new image now, before any object is stored. */
export async function preflightOutboundImage(
  tx: Tx,
  access: SendAccess,
  input: {
    readonly userId: string;
    readonly conversationId: string;
    readonly externalMessageId: string;
    readonly fingerprint: ImageFingerprint;
  },
): Promise<{ readonly replay: OutboundRow } | { readonly proceed: true }> {
  if (!isUuid(input.conversationId)) throw scopedNotFound();
  const conversationId = input.conversationId.toLowerCase();
  const matches = imageReplayMatch(input.fingerprint);
  const conversation = await findSendConversation(tx, access, conversationId);
  if (conversation === undefined) {
    const own = await ownReplay(tx, conversationId, input.userId, input.externalMessageId, matches);
    if (own !== undefined) return { replay: own };
    throw scopedNotFound();
  }
  const accountId = conversation.accountId;
  const check = await replayCheck(
    tx,
    accountId,
    conversationId,
    input.userId,
    input.externalMessageId,
    matches,
  );
  if (check.kind === 'replay') return { replay: check.row };
  if (check.kind === 'conflict') throw conflict('IDEMPOTENCY_KEY_REUSED');
  assertCanSend(conversation);
  return { proceed: true };
}

/** The shared staff outbound write path: scope, first-reply assignment, idempotency and the queued
 * row with its send job. Text and image differ only in the stored content and attachment row. */
async function queueOutbound(
  tx: Tx,
  access: SendAccess,
  input: {
    readonly tenantId: string;
    readonly userId: string;
    readonly conversationId: string;
    readonly externalMessageId: string;
  },
  payload: OutboundPayload,
  audit: AuditWriter,
): Promise<{ replayed: boolean; row: OutboundRow }> {
  const { userId, externalMessageId: key } = input;
  if (!isUuid(input.conversationId)) throw scopedNotFound();
  const conversationId = input.conversationId.toLowerCase();
  const matches: ReplayMatch =
    payload.kind === 'text'
      ? (row) => row.rawText === payload.text
      : imageReplayMatch(payload.attachment);
  const conversation = await findSendConversation(tx, access, conversationId);
  if (conversation === undefined) {
    // The caller's own retry of a message it already queued (e.g. the loser of the queue race,
    // whose thread has since left the queue): replay it. Nothing else passes here.
    const own = await ownReplay(tx, conversationId, userId, key, matches);
    if (own !== undefined) return { replayed: true, row: own };
    throw scopedNotFound();
  }
  const { accountId, customerId } = conversation;
  // A candidate for the first-reply self-assignment: the thread was in the queue at the check and
  // the sender's queue reach covers one of its account's branches (S15-04a; an assigned sender
  // of a queue thread, e.g. its technician, is a candidate too: the insert then does nothing).
  const candidate =
    conversation.inQueue === true &&
    conversation.threadType === 'user' &&
    customerId !== null &&
    queueCovers(access.queueReach, conversation.branchIds);
  // Lock order as ingest: the customer, then the conversation (erd.md decision 21). The
  // conversation lock (by id, the scope is not checked again after waiting) serializes two
  // requests of one idempotency key before findByKey.
  const locked = candidate ? await lockCustomer(tx, customerId) : false;
  await tx.execute(sql`SELECT 1 FROM conversations WHERE id = ${conversationId} FOR UPDATE`);

  const check = await replayCheck(tx, accountId, conversationId, userId, key, matches);
  if (check.kind === 'replay') return { replayed: true, row: check.row };
  if (check.kind === 'conflict') throw conflict('IDEMPOTENCY_KEY_REUSED');
  assertCanSend(conversation);

  const { id, sentAt } = await writeQueued(tx, {
    ...input,
    conversationId,
    accountId,
    origin: 'staff',
    ...(payload.kind === 'text'
      ? { text: payload.text }
      : {
          text: null,
          contentKind: 'photo' as const,
          msgType: 'chat.photo',
          preview: null,
          id: payload.messageId,
          sentAt: payload.sentAt,
          attachment: payload.attachment,
        }),
  });
  // The first sender into the queue becomes the `sale`, in this transaction (one winner: the
  // customer lock; a loser's message is still queued above).
  if (candidate && locked)
    await autoAssignFirstReply(tx, audit, { customerId, userId, conversationId });
  const row = await loadMessage(tx, id, sentAt);
  return { replayed: false, row: row! };
}

/** The staff message of `externalMessageId`, new (`queued` + one job) or replayed (no job). */
export async function queueOutboundMessage(
  tx: Tx,
  access: SendAccess,
  input: QueueOutboundInput,
  audit: AuditWriter,
): Promise<{ replayed: boolean; row: OutboundRow }> {
  return queueOutbound(tx, access, input, { kind: 'text', text: input.text }, audit);
}

/** The staff image of `externalMessageId`, new (`queued` + one stored attachment) or replayed. */
export async function queueOutboundImage(
  tx: Tx,
  access: SendAccess,
  input: QueueOutboundImageInput,
  audit: AuditWriter,
): Promise<{ replayed: boolean; row: OutboundRow }> {
  return queueOutbound(
    tx,
    access,
    input,
    {
      kind: 'image',
      messageId: input.messageId,
      sentAt: input.sentAt,
      attachment: input.attachment,
    },
    audit,
  );
}

/** True when an attachment row of this tenant/object exists (a commit that may still have won). */
export async function attachmentObjectExists(
  tx: Tx,
  tenantId: string,
  storageKey: string,
): Promise<boolean> {
  const { rows } = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM attachments
    WHERE tenant_id = ${tenantId}::uuid AND storage_key = ${storageKey}) AS "found"`);
  return rows[0]?.found === true;
}

/** Shared S2-14 write path. Caller holds the conversation lock and has checked replay. */
async function writeQueued(
  tx: Tx,
  input: {
    tenantId: string;
    conversationId: string;
    accountId: string;
    externalMessageId: string;
    text: string | null;
    /** Default: text/webchat. An image stores a photo row and its attachment in this transaction. */
    contentKind?: 'text' | 'photo';
    msgType?: string;
    preview?: string | null;
    /** Pre-generated for an image upload (its storage key was built from these ids). */
    id?: string;
    sentAt?: string;
    attachment?: OutboundImageAttachment;
    origin: 'staff' | 'system' | 'campaign';
    userId: string | null;
    priority?: 'manual' | 'reminder';
    /** S6-09c (erd.md decision 43): the row is written with attempt 0 already claimed and no job;
     * the caller (the campaign.send runner) pushes it itself. */
    claimed?: boolean;
  },
): Promise<{ id: string; sentAt: string }> {
  const {
    tenantId,
    conversationId,
    accountId,
    externalMessageId: key,
    text,
    origin,
    userId,
  } = input;
  // Platform block (Zalo system accounts): no origin may queue a message to such a contact. To staff
  // the conversation does not exist (404), as when it is out of scope.
  if (await isBlockedConversation(tx, conversationId)) throw scopedNotFound();
  const id = input.id ?? uuidv7();
  const sentAt = input.sentAt ?? new Date().toISOString();
  const contentKind = input.contentKind ?? 'text';
  const msgType = input.msgType ?? 'webchat';
  const preview = input.preview === undefined ? previewOf(text) : input.preview;
  const claimed = input.claimed === true;
  // A claimed row: attempt 0 is taken (send_attempts 1, send_error the in-flight `unknown`).
  await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
      channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
      send_status, sent_by_user_id, received_at, send_attempts, send_error)
    VALUES (${id}, current_setting('app.tenant_id')::uuid, ${sentAt}, ${conversationId},
      ${accountId}, 'outbound', ${origin}, ${msgType}, ${contentKind}, ${text}, ${key}, 'queued',
      ${userId}, ${sentAt}, ${claimed ? 1 : 0}, ${claimed ? 'unknown' : null})`);
  // No ON CONFLICT: a concurrent duplicate is 23505, the whole transaction rolls back.
  await tx.execute(sql`INSERT INTO message_keys (id, tenant_id, channel_account_id, kind,
      conversation_id, key, message_id, message_sent_at)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${accountId},
      'external_message_id', NULL, ${key}, ${id}, ${sentAt})`);
  if (input.attachment !== undefined) {
    const a = input.attachment;
    await tx.execute(sql`INSERT INTO attachments (id, tenant_id, message_id, message_sent_at,
        position, kind, status, storage_key, stored_at, mime_type, size_bytes, width, height)
      VALUES (${a.id}, current_setting('app.tenant_id')::uuid, ${id}, ${sentAt}, 0, 'photo',
        'stored', ${a.storageKey}, ${sentAt}, ${a.mimeType}, ${a.sizeBytes}, ${a.width},
        ${a.height})`);
  }
  const current = await lockConversationState(tx, conversationId);
  const msg = { id, sentAt, origin, direction: 'outbound', preview } as const;
  await applyConversation(tx, conversationId, nextConversation(current, msg));
  // S3-16b (US-INB-15; brainstorm §3.2): the reply counts at queue time, under the row lock.
  if (origin === 'staff')
    await applySlaMessage(tx, {
      conversationId,
      messageId: id,
      sentAt,
      origin,
      delivery: 'live',
      responderUserId: userId,
    });
  await writeChatEvent(tx, MESSAGE_RECEIVED_EVENT, {
    conversationId,
    messageId: id,
    sentAt,
    direction: 'outbound',
    origin,
    contentKind,
  });
  if (claimed) return { id, sentAt };
  const account = await verifyAccount(tx, accountId, accountBelongsToTenant);
  await enqueue(tx, sendJob(tenantId, id, input.priority), account);
  return { id, sentAt };
}

/** S6-09c (erd.md decision 43): the campaign message of one recipient, inside the campaign.send
 * runner's transaction, attempt 0 already claimed and no job (the runner pushes it after commit).
 * The caller holds the recipient row; the conversation is locked here, before the message
 * (campaign_recipients → conversations → messages). No user, no SLA, no assignment. */
export async function queueCampaignMessage(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly conversationId: string;
    readonly accountId: string;
    readonly externalMessageId: string;
    readonly text: string;
    /** US-CMP-26: the campaign's shared stored image; the message is then one captioned photo. */
    readonly image?: Omit<OutboundImageAttachment, 'id'> | undefined;
  },
): Promise<{ id: string; sentAt: string }> {
  await lockConversationState(tx, input.conversationId);
  const { image, ...message } = input;
  return writeQueued(tx, {
    ...message,
    ...(image === undefined
      ? {}
      : {
          contentKind: 'photo' as const,
          msgType: 'chat.photo',
          attachment: { id: uuidv7(), ...image },
        }),
    origin: 'campaign',
    userId: null,
    claimed: true,
  });
}

export type QueueSystemInput = Omit<QueueOutboundInput, 'userId'> & {
  readonly priority?: 'manual' | 'reminder';
};
type SystemQueueResult =
  | { queued: true; row: OutboundRow }
  | { queued: false; reason: 'replayed' | 'not_found' | 'not_one_to_one' | 'channel_removed' };

/** For already-authorized domain operations, inside their withTenant transaction. No user scope,
 * customer lock or assignment: only the conversation is locked, never the channel account. */
export async function queueSystemMessage(
  tx: Tx,
  input: QueueSystemInput,
): Promise<SystemQueueResult> {
  if (!isUuid(input.conversationId)) throw scopedNotFound();
  const conversationId = input.conversationId.toLowerCase();
  const { rows } = await tx.execute<{
    accountId: string;
    lifecycle: string;
    threadType: string;
    customerId: string | null;
  }>(sql`SELECT c.channel_account_id::text AS "accountId", ca.lifecycle,
      c.thread_type AS "threadType", c.customer_id::text AS "customerId"
    FROM conversations c JOIN channel_accounts ca
      ON ca.tenant_id = c.tenant_id AND ca.id = c.channel_account_id
    WHERE c.id = ${conversationId} FOR UPDATE OF c`);
  const conversation = rows[0];
  if (conversation === undefined) return { queued: false, reason: 'not_found' };
  const { accountId } = conversation;
  const existing = await findByKey(
    tx,
    accountId,
    'external_message_id',
    input.externalMessageId,
    null,
  );
  if (existing !== null && !('placeholder' in existing)) {
    const row = await loadMessage(tx, existing.messageId, existing.sentAt);
    if (row?.conversationId === conversationId && row.message.origin === 'system')
      return { queued: false, reason: 'replayed' };
  }
  if (conversation.threadType !== 'user' || conversation.customerId === null)
    return { queued: false, reason: 'not_one_to_one' };
  if (conversation.lifecycle === 'removed') return { queued: false, reason: 'channel_removed' };
  if (await isBlockedConversation(tx, conversationId))
    return { queued: false, reason: 'not_found' };
  const { id, sentAt } = await writeQueued(tx, {
    ...input,
    conversationId,
    accountId,
    origin: 'system',
    userId: null,
  });
  return { queued: true, row: (await loadMessage(tx, id, sentAt))! };
}

/** A failed staff message with a retryable error back to `queued`, with a new job. */
export async function retryFailedMessage(
  tx: Tx,
  sendAccess: ScopeAccess,
  input: { readonly tenantId: string; readonly messageId: string },
): Promise<OutboundRow> {
  const { tenantId } = input;
  if (!isUuid(input.messageId)) throw scopedNotFound();
  const messageId = input.messageId.toLowerCase();
  const target = sql`m.id = ${messageId}::uuid AND m.merged_into_id IS NULL`;
  // A Zalo id (late echo after `failed`) is delivery evidence: never resend, the customer has it.
  // `undelivered` is that rule's one definition: the row is held FOR UPDATE, so it cannot change
  // before the UPDATE below. The account row is deliberately NOT locked (lock order vs ingest and
  // the late-echo handler, account first); a removal after this read is left to the relay.
  const locked = await tx.execute<RetryRow>(sql`SELECT m.sent_at::text AS "sentAt",
      m.conversation_id::text AS "conversationId", m.channel_account_id::text AS "accountId",
      m.origin, m.send_status AS "sendStatus", m.send_error AS "sendError",
      m.send_attempts AS "sendAttempts", ca.lifecycle, ca.session_state AS "sessionState",
      ca.status_reason AS "statusReason",
      (m.zalo_msg_id IS NULL AND m.cli_msg_id IS NULL) AS "undelivered"
    FROM messages m
    JOIN conversations
      ON conversations.tenant_id = m.tenant_id AND conversations.id = m.conversation_id
    JOIN channel_accounts ca ON ca.tenant_id = m.tenant_id AND ca.id = m.channel_account_id
    WHERE ${scopedWhere(CONVERSATION_VIEW, sendAccess, target, conversationNotBlockedSql())} FOR UPDATE OF m`);
  const found = locked.rows[0];
  if (found === undefined) throw scopedNotFound();
  const retryable =
    found.origin === 'staff' &&
    found.sendStatus === 'failed' &&
    found.undelivered === true &&
    (RETRYABLE_SEND_ERRORS as readonly (string | null)[]).includes(found.sendError) &&
    Number(found.sendAttempts) < MAX_SEND_ATTEMPTS;
  if (!retryable) throw conflict('MESSAGE_NOT_RETRYABLE');
  assertCanSend(found);

  const updated = await tx.execute(sql`UPDATE messages
    SET send_status = 'queued', send_error = NULL, send_sdk_code = NULL, updated_at = now()
    WHERE id = ${messageId}::uuid AND sent_at = ${found.sentAt}::timestamptz
      AND send_status = 'failed'`);
  if (updated.rowCount !== 1) throw conflict('MESSAGE_NOT_RETRYABLE'); // defensive
  const row = await loadMessage(tx, messageId, found.sentAt);
  await writeChatEvent(tx, MESSAGE_STATUS_CHANGED_EVENT, {
    conversationId: found.conversationId,
    messageId,
    sentAt: row!.message.sentAt,
    status: 'queued',
    error: null,
  });
  const account = await verifyAccount(tx, found.accountId, accountBelongsToTenant);
  await enqueue(tx, sendJob(tenantId, messageId), account);
  return row!;
}
