import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { ThreadType } from '@spamkt/shared';
import { CONVERSATION_UPDATED_EVENT, writeChatEvent } from '../chat-events.js';
import { writeCustomerCreatedEvent } from '../../customer/customer-events.js';
import { sqlStateOf, type Tx } from '../../../platform/db/index.js';
import {
  insertProfilePhone,
  linkZaloPhone,
  recordIdentityConflict,
  type PhoneHint,
} from '../../customer/zalo-profile-link.js';
import { globalIdOwner, insertGlobalId, lockGlobalId } from '../../customer/customer-global-id.js';
import type { LockedAccount } from '../../channel/inbound/ingest.js';
import type { ConversationState } from './conversation-state.js';

// Transaction objects are not reused; weak keys release dedupe state after commit/rollback.
const emitted = new WeakMap<Tx, Map<string, string>>();
async function conversationEvent(tx: Tx, id: string): Promise<void> {
  const ids = emitted.get(tx) ?? new Map<string, string>();
  const row = await lockConversationState(tx, id);
  const signature = JSON.stringify([row.status, new Date(row.lastMessageAt).toISOString()]);
  if (ids.get(id) === signature) return;
  await writeChatEvent(tx, CONVERSATION_UPDATED_EVENT, {
    conversationId: id,
    status: row.status,
    lastMessageAt: new Date(row.lastMessageAt).toISOString(),
  });
  ids.set(id, signature);
  emitted.set(tx, ids);
}

export async function findOrCreateCustomer(
  tx: Tx,
  account: LockedAccount,
  uid: string,
  name: string | null,
  hint?: PhoneHint | null,
  globalId?: string | null,
  // S15-15e: the friend-list sweep creates zalo_sync customers (never a new-customer campaign).
  source: 'zalo' | 'zalo_sync' = 'zalo',
): Promise<string> {
  if (!hint && !globalId) return findCustomer(tx, account, uid, name, undefined, null, source);
  // A unique race with a manual phone write must roll back the new customer and its outbox too.
  await tx.execute(sql`SAVEPOINT profile_customer`);
  try {
    const id = await findCustomer(tx, account, uid, name, hint ?? undefined, globalId, source);
    await tx.execute(sql`RELEASE SAVEPOINT profile_customer`);
    return id;
  } catch (error) {
    if (sqlStateOf(error) !== '23505') throw error;
    await tx.execute(sql`ROLLBACK TO SAVEPOINT profile_customer`);
    await tx.execute(sql`RELEASE SAVEPOINT profile_customer`);
    return findOrCreateCustomer(tx, account, uid, name, hint, globalId, source);
  }
}
/** S15-14c (ADR 0003 M13, M17): the effective customer of `customerId`, locked like the UID
 * owner branch below; follows a merge committed while waiting for the lock. */
async function lockEffective(tx: Tx, customerId: string): Promise<string> {
  for (let id = customerId; ;) {
    const row = await tx.execute<{ merged: string | null }>(sql`
      SELECT merged_into_id AS merged FROM customers WHERE id = ${id} FOR NO KEY UPDATE`);
    const merged = row.rows[0]?.merged ?? null;
    if (merged === null) return id;
    id = merged;
  }
}
async function findCustomer(
  tx: Tx,
  account: LockedAccount,
  uid: string,
  name: string | null,
  hint?: PhoneHint,
  globalId?: string | null,
  source: 'zalo' | 'zalo_sync' = 'zalo',
): Promise<string> {
  const found = await tx.execute<{
    customerId: string;
    identityId: string;
    identityName: string | null;
  }>(sql`
    SELECT customer_id AS "customerId", id AS "identityId", display_name AS "identityName"
    FROM customer_identities
    WHERE channel_account_id = ${account.id} AND kind = 'zalo_uid' AND value = ${uid}
  `);
  let id = found.rows[0]?.customerId;
  // S15-14c (ADR 0003 M13, M17, A17): a new UID whose globalId already has an owner in this tenant
  // joins that owner. Lock order: account (held) -> cgid -> cphone -> customers. The UID stays tied
  // to this account; a known UID ignores g here (the sweep applies it). g is never logged.
  const g = !found.rows[0] && globalId ? globalId : null;
  let gOwner: string | null = null;
  let gConflict: string | null = null;
  if (g) {
    await lockGlobalId(tx, g);
    gOwner = await globalIdOwner(tx, g);
    if (gOwner) {
      const occupied = await tx.execute(sql`SELECT 1 FROM customer_identities i
        JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
        WHERE COALESCE(c.merged_into_id, c.id) = ${gOwner} AND i.kind = 'zalo_uid'
          AND i.channel_account_id = ${account.id}`);
      // This account already addresses g's owner through another UID: never attach a second one.
      if (occupied.rows.length) gConflict = gOwner;
      else id = gOwner;
    }
  }
  const link = hint
    ? await linkZaloPhone(tx, { ...hint, accountId: account.id, uidOwner: id ?? null })
    : null;
  if (gOwner && !gConflict) {
    // linkZaloPhone already locked the g owner's effective id; otherwise lock it here.
    id = link?.customerId ?? (await lockEffective(tx, gOwner));
  }
  if (!id && link?.outcome === 'use_owner') id = link.customerId!;
  if (!id) {
    id = uuidv7();
    // ADR 0003 M19: no primary branch; branch membership comes from the conversation on this
    // account (M6). S15-14 (A17): every ingest-created customer is provisional until staff edit
    // it or the globalId sweep merges it.
    await tx.execute(sql`
      INSERT INTO customers (id, tenant_id, display_name, source, provisional)
      VALUES (${id}, current_setting('app.tenant_id')::uuid, ${name}, ${source}, true)
    `);
    await writeCustomerCreatedEvent(tx, { customerId: id, source });
    if (hint && link?.outcome === 'create_with_phone') await insertProfilePhone(tx, id, hint);
  }
  if (!found.rows[0]) {
    // The processor's account lock serializes identity creation for this account.
    await tx.execute(sql`
      INSERT INTO customer_identities (id, tenant_id, customer_id, kind, channel_account_id, value, display_name)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${id}, 'zalo_uid', ${account.id}, ${uid}, ${name})
      ON CONFLICT (tenant_id, channel_account_id, value) WHERE kind = 'zalo_uid' DO NOTHING
    `);
    if (link?.outcome === 'conflict_uid')
      await recordIdentityConflict(tx, {
        kind: 'uid',
        customerId: id,
        otherCustomerId: link.customerId!,
        channelAccountId: account.id,
      });
    if (gConflict && gConflict !== id)
      await recordIdentityConflict(tx, {
        kind: 'global_id',
        customerId: id,
        otherCustomerId: gConflict,
        channelAccountId: account.id,
      });
    else if (g && !gOwner) {
      // A profile already holding another g keeps it; no conflict row (it would pair id with
      // itself, as in applyGlobalId).
      const other = await tx.execute(sql`SELECT 1 FROM customer_global_ids g
        JOIN customers c ON c.tenant_id = g.tenant_id AND c.id = g.customer_id
        WHERE COALESCE(c.merged_into_id, c.id) = ${id}::uuid`);
      if (!other.rows.length)
        await insertGlobalId(tx, { globalId: g, customerId: id, accountId: account.id });
    }
  } else {
    // S3-11c, US-CUS-05, brainstorm §4.3-4.4, invariants 4, 5: wait for a merge,
    // then follow its committed target. Lock order remains customer before conversation;
    // identities remain account-scoped, never matched across accounts by uid.
    if (link?.customerId)
      id = link.customerId; // link already locked the effective owner.
    else {
      const effective = await tx.execute<{ id: string }>(sql`
        SELECT COALESCE(merged_into_id, id) AS id FROM customers WHERE id = ${id} FOR NO KEY UPDATE
      `);
      id = effective.rows[0]!.id;
    }
    const { identityId, identityName } = found.rows[0]!;
    if (name !== null) {
      if (name !== identityName)
        await tx.execute(sql`UPDATE customer_identities SET display_name = ${name}, updated_at = now()
          WHERE id = ${identityId}`);
      // Apart from the identity: a phone lookup or the 0147 backfill may already have named the
      // identity while the profile is still blank. IS DISTINCT FROM keeps an unchanged name a no-op.
      await tx.execute(sql`UPDATE customers SET display_name = ${name}, updated_at = now()
        WHERE id = ${id} AND (display_name IS NULL OR display_name = ${identityName})
          AND display_name IS DISTINCT FROM ${name}`);
    }
  }
  return id;
}

export type ConversationInit = ConversationState;
type ConversationRow = Pick<ConversationState, keyof ConversationState> & { id: string };
export async function lockConversation(
  tx: Tx,
  account: LockedAccount,
  threadType: ThreadType,
  threadId: string,
  customerId: string | null,
  init: ConversationInit,
): Promise<ConversationState & { id: string; created: boolean }> {
  const inserted = await tx.execute<{ id: string }>(sql`
    INSERT INTO conversations (id, tenant_id, channel_account_id, branch_id, thread_type, thread_id,
      customer_id, status, status_at, last_message_at, last_message_id, last_message_preview,
      last_message_direction, last_inbound_at)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${account.id}, ${account.branchId},
      ${threadType}, ${threadId}, ${customerId}, ${init.status}, ${init.statusAt}, ${init.lastMessageAt},
      ${init.lastMessageId}, ${init.lastMessagePreview}, ${init.lastMessageDirection}, ${init.lastInboundAt})
    ON CONFLICT (tenant_id, channel_account_id, thread_type, thread_id) DO NOTHING RETURNING id
  `);
  if (inserted.rows[0]) {
    await conversationEvent(tx, inserted.rows[0].id);
    return { ...init, id: inserted.rows[0].id, created: true };
  }
  const found = await tx.execute<ConversationRow>(sql`
    SELECT id, status, status_at::text AS "statusAt", last_message_at::text AS "lastMessageAt",
      last_message_id AS "lastMessageId", last_message_preview AS "lastMessagePreview",
      last_message_direction AS "lastMessageDirection", last_inbound_at::text AS "lastInboundAt"
    FROM conversations WHERE channel_account_id = ${account.id} AND thread_type = ${threadType}
      AND thread_id = ${threadId} FOR UPDATE
  `);
  return { ...found.rows[0]!, created: false };
}
/**
 * S15-05b (ADR 0003 M10 step 3): open the 1-1 thread of a known zalo_uid identity for a first
 * outbound message on an active account. Lock order customer -> conversation, as ingest; a merged
 * or missing customer gets nothing. branch_id is the account's creating branch (M3), status
 * `waiting` (first message outbound). The times use the app clock so that the message writeQueued
 * stamps right after (same clock, later) becomes the last message. No event here: writeQueued ->
 * applyConversation emits conversation.updated. A thread already owned by another customer -> null.
 */
export async function openOutboundUserConversation(
  tx: Tx,
  input: { accountId: string; uid: string; customerId: string },
): Promise<string | null> {
  const { accountId, uid, customerId } = input;
  const customer = await tx.execute<{ merged: string | null }>(sql`
    SELECT merged_into_id AS merged FROM customers WHERE id = ${customerId} FOR NO KEY UPDATE`);
  if (customer.rows[0] === undefined || customer.rows[0].merged !== null) return null;
  // A plain read (no lock on channel_accounts: ingest locks it, #456); removed -> nothing.
  const account = await tx.execute<{ branchId: string }>(sql`
    SELECT branch_id::text AS "branchId" FROM channel_accounts
    WHERE id = ${accountId} AND lifecycle = 'active'`);
  if (account.rows[0] === undefined) return null;
  const at = new Date().toISOString();
  const inserted = await tx.execute<{ id: string }>(sql`
    INSERT INTO conversations (id, tenant_id, channel_account_id, branch_id, thread_type, thread_id,
      customer_id, status, status_at, last_message_at, last_message_id, last_message_preview,
      last_message_direction, last_inbound_at)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${accountId},
      ${account.rows[0].branchId}, 'user', ${uid}, ${customerId}, 'waiting', ${at}, ${at},
      NULL, NULL, NULL, NULL)
    ON CONFLICT (tenant_id, channel_account_id, thread_type, thread_id) DO NOTHING RETURNING id::text
  `);
  if (inserted.rows[0]) return inserted.rows[0].id;
  const found = await tx.execute<{ id: string; customerId: string | null }>(sql`
    SELECT id::text, customer_id::text AS "customerId" FROM conversations
    WHERE channel_account_id = ${accountId} AND thread_type = 'user' AND thread_id = ${uid}`);
  const row = found.rows[0];
  return row !== undefined && row.customerId === customerId.toLowerCase() ? row.id : null;
}
export async function applyConversation(
  tx: Tx,
  conversationId: string,
  changes: ConversationState | null,
): Promise<void> {
  if (!changes) return;
  await tx.execute(sql`
    UPDATE conversations SET status = ${changes.status}, status_at = ${changes.statusAt},
      last_message_at = ${changes.lastMessageAt}, last_message_id = ${changes.lastMessageId},
      last_message_preview = ${changes.lastMessagePreview}, last_message_direction = ${changes.lastMessageDirection},
      last_inbound_at = ${changes.lastInboundAt}, updated_at = now() WHERE id = ${conversationId}
  `);
  await conversationEvent(tx, conversationId);
}

export async function repointLastMessage(tx: Tx, conversationId: string, from: string, to: string) {
  const changed =
    await tx.execute(sql`UPDATE conversations SET last_message_id = ${to}, updated_at = now()
    WHERE id = ${conversationId} AND last_message_id = ${from}`);
  if (changed.rowCount) await conversationEvent(tx, conversationId);
}
export async function clearPreviewIfLast(tx: Tx, conversationId: string, messageId: string) {
  const changed =
    await tx.execute(sql`UPDATE conversations SET last_message_preview = NULL, updated_at = now()
    WHERE id = ${conversationId} AND last_message_id = ${messageId} AND last_message_preview IS NOT NULL`);
  if (changed.rowCount) await conversationEvent(tx, conversationId);
}
/** Puts back a preview that was cleared, when its message turns out to be sent after all. */
export async function restorePreviewIfLast(
  tx: Tx,
  conversationId: string,
  messageId: string,
  preview: string | null,
) {
  if (preview === null) return;
  const changed =
    await tx.execute(sql`UPDATE conversations SET last_message_preview = ${preview}, updated_at = now()
    WHERE id = ${conversationId} AND last_message_id = ${messageId} AND last_message_preview IS NULL`);
  if (changed.rowCount) await conversationEvent(tx, conversationId);
}
export async function lockConversationState(tx: Tx, conversationId: string) {
  const result = await tx.execute<ConversationRow>(sql`
    SELECT id, status, status_at::text AS "statusAt", last_message_at::text AS "lastMessageAt",
      last_message_id AS "lastMessageId", last_message_preview AS "lastMessagePreview",
      last_message_direction AS "lastMessageDirection", last_inbound_at::text AS "lastInboundAt"
    FROM conversations WHERE id = ${conversationId} FOR UPDATE
  `);
  return result.rows[0]!;
}
