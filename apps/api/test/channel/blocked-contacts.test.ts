// Platform block of Zalo system accounts (packages/shared blocked-contacts.ts): no outbound write,
// campaign audience or campaign send may reach a contact whose globalId is blocked. Real spa_app
// transactions under RLS.
import { PLATFORM_BLOCKED_GLOBAL_IDS, parseSegmentFilter } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import {
  conversationNotInBlockedSetSql,
  isBlockedConversation,
  isBlockedCustomer,
  isBlockedThread,
} from '../../src/modules/channel/blocked-contacts.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  findConversationInScope,
  listConversationIdsInScope,
} from '../../src/modules/chat/conversation-scope.js';
import { customerScopeWhere } from '../../src/modules/customer/customer-scope.js';
import { findAssignTarget } from '../../src/modules/chat/assignees/assignee-writes.js';
import { markDone } from '../../src/modules/chat/message-page.repository.js';
import { findNoteTarget } from '../../src/modules/chat/notes/notes.repository.js';
import { applyMerge } from '../../src/modules/customer/customer-merge.repository.js';
import { loadProfiles } from '../../src/modules/customer/import/match-import.repository.js';
import { DASHBOARD_CARD_SQL } from '../../src/modules/dashboard/dashboard-cards.js';
import { candidateCustomerIds } from '../../src/modules/campaign/campaign-eligibility.repository.js';
import { matchingCustomerIds } from '../../src/modules/campaign/segment-preview.repository.js';
import {
  queueCampaignMessage,
  queueSystemMessage,
  retryFailedMessage,
} from '../../src/modules/chat/send/outbound.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { onGatewayConnection } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const BLOCKED = PLATFORM_BLOCKED_GLOBAL_IDS[0]!;
// customer_global_ids is unique per (tenant, globalId): each test gets its own tenant.
let tenantId: string;
let accountId: string;
let branchId: string;
beforeEach(async () => {
  tenantId = await createTestTenant(`Blocked ${uuidv7()}`);
  branchId = uuidv7();
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: 'Owner',
      email: `${userId}@spa.vn`,
      status: 'active',
    });
    const account = await createChannelAccount(
      tx,
      { tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
      100,
    );
    if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    accountId = account.id;
  });
});

/** A 1-1 conversation of a customer carrying `globalId` (none when null). */
async function thread(globalId: string | null, provisional = true) {
  const customerId = uuidv7();
  const conversationId = uuidv7();
  const uid = `uid-${uuidv7()}`;
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, provisional)
      VALUES (${customerId}, ${tenantId}, 'zalo', ${provisional})`);
    await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind,
        channel_account_id, value)
      VALUES (${uuidv7()}, ${tenantId}, ${customerId}, 'zalo_uid', ${accountId}, ${uid})`);
    if (globalId !== null)
      await tx.execute(sql`INSERT INTO customer_global_ids (tenant_id, global_id, customer_id,
          source_channel_account_id)
        VALUES (${tenantId}, ${globalId}, ${customerId}, ${accountId})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${conversationId}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user',
        ${uid}, 'open', now(), now())`);
  });
  return { customerId, conversationId, uid };
}

describe('platform blocked contacts', () => {
  it('recognizes a blocked customer, thread and conversation, and only those', async () => {
    const system = await thread(BLOCKED);
    const person = await thread(`G${uuidv7().replaceAll('-', '').toUpperCase()}`);
    const plain = await thread(null);
    await withTenant(tenantId, async (tx) => {
      expect(await isBlockedCustomer(tx, system.customerId)).toBe(true);
      expect(await isBlockedThread(tx, accountId, system.uid)).toBe(true);
      expect(await isBlockedConversation(tx, system.conversationId)).toBe(true);
      for (const other of [person, plain]) {
        expect(await isBlockedCustomer(tx, other.customerId)).toBe(false);
        expect(await isBlockedThread(tx, accountId, other.uid)).toBe(false);
        expect(await isBlockedConversation(tx, other.conversationId)).toBe(false);
      }
    });
  });

  it('refuses a system message to a blocked conversation and queues one to a normal one', async () => {
    const system = await thread(BLOCKED);
    const plain = await thread(null);
    const send = (conversationId: string) =>
      withTenant(tenantId, (tx) =>
        queueSystemMessage(tx, {
          tenantId,
          conversationId,
          externalMessageId: uuidv7(),
          text: 'Hello',
        }),
      );
    expect(await send(system.conversationId)).toEqual({ queued: false, reason: 'not_found' });
    expect(await send(plain.conversationId)).toMatchObject({ queued: true });
    const stored = await withTenant(
      tenantId,
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT 1 FROM messages WHERE conversation_id = ${system.conversationId}`,
          )
        ).rows.length,
    );
    expect(stored).toBe(0);
  });

  it('refuses a campaign message to a blocked conversation (the shared write path)', async () => {
    const system = await thread(BLOCKED);
    await expect(
      withTenant(tenantId, (tx) =>
        queueCampaignMessage(tx, {
          tenantId,
          conversationId: system.conversationId,
          accountId,
          externalMessageId: uuidv7(),
          text: 'Hello',
        }),
      ),
    ).rejects.toThrow();
    const stored = await withTenant(
      tenantId,
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT 1 FROM messages WHERE conversation_id = ${system.conversationId}`,
          )
        ).rows.length,
    );
    expect(stored).toBe(0);
  });

  it('keeps a blocked customer out of every campaign audience', async () => {
    const system = await thread(BLOCKED);
    const plain = await thread(null);
    const parsed = parseSegmentFilter(1, {});
    if (!parsed.ok) throw new Error('FILTER_FIXTURE');
    const ids = await withTenant(tenantId, (tx) => matchingCustomerIds(tx, parsed.filter));
    expect(ids).toContain(plain.customerId);
    expect(ids).not.toContain(system.customerId);
  });

  it('shows neither the conversation nor the customer in any list, even to an owner', async () => {
    const page = await thread(PLATFORM_BLOCKED_GLOBAL_IDS[1]!);
    const plain = await thread(null);
    const all = { all: true, branchIds: [], assigned: false, own: false };
    const access = { userId: uuidv7(), view: all, queue: all };
    await withTenant(tenantId, async (tx) => {
      expect(await listConversationIdsInScope(tx, access, { limit: 50 })).toEqual([
        plain.conversationId,
      ]);
      await expect(findConversationInScope(tx, access, page.conversationId)).rejects.toThrow();
      const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM customers
        WHERE ${customerScopeWhere({ userId: access.userId, view: all, phone: undefined })}`);
      expect(rows.map((r) => r.id)).toEqual([plain.customerId]);
    });
  });

  const all = { all: true, branchIds: [], assigned: false, own: false };
  const access = () => ({ userId: uuidv7(), view: all, queue: all });
  const shown = async (conversationId: string) =>
    withTenant(tenantId, async (tx) =>
      (await listConversationIdsInScope(tx, access(), { limit: 50 })).includes(conversationId),
    );

  it.each<[string, (tx: Tx, customerId: string) => Promise<unknown>]>([
    [
      'edited by staff',
      (tx, id) => tx.execute(sql`UPDATE customers SET provisional = false WHERE id = ${id}`),
    ],
    [
      'with another globalId',
      (tx, id) =>
        tx.execute(sql`INSERT INTO customer_global_ids (tenant_id, global_id, customer_id,
        source_channel_account_id) VALUES (${tenantId}, 'GPERSON', ${id}, ${accountId})`),
    ],
    [
      'with a phone',
      (tx, id) =>
        tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value,
        value_bidx) VALUES (${uuidv7()}, ${tenantId}, ${id}, 'phone', '+84912345678',
        decode(repeat('ab', 32), 'hex'))`),
    ],
  ])('never hides or mutes a real person %s who holds a blocked globalId', async (_, person) => {
    const a = await thread(BLOCKED);
    await withTenant(tenantId, (tx) => person(tx, a.customerId));
    await withTenant(tenantId, async (tx) => {
      expect(await isBlockedCustomer(tx, a.customerId)).toBe(false);
      expect(await isBlockedThread(tx, accountId, a.uid)).toBe(false);
      expect(await isBlockedConversation(tx, a.conversationId)).toBe(false);
    });
    expect(await shown(a.conversationId)).toBe(true);
  });

  it('keeps a customer whom staff merged with a page, and hides only the thread of the page', async () => {
    const person = await thread(null);
    const page = await thread(BLOCKED);
    const [user] = await withTenant(tenantId, (tx) => tx.select({ id: users.id }).from(users));
    await onGatewayConnection(async (query) => {
      await query('BEGIN');
      await query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await query(
        `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id,
           global_id, is_friend, last_synced_at)
         VALUES ($1, $2, $3, 'user', $4, $5, true, now())`,
        [uuidv7(), tenantId, accountId, page.uid, BLOCKED],
      );
      await query('COMMIT');
    });
    await withTenant(tenantId, async (tx) => {
      await applyMerge(tx, {
        keptId: person.customerId,
        mergedId: page.customerId,
        actor: { kind: 'user', userId: user!.id },
      });
      expect(await isBlockedThread(tx, accountId, person.uid)).toBe(false);
      expect(await isBlockedThread(tx, accountId, page.uid)).toBe(true);
    });
    expect(await shown(person.conversationId)).toBe(true);
    expect(await shown(page.conversationId)).toBe(false);
    const { rows: counted } = await withTenant(tenantId, (tx) =>
      tx.execute<{ id: string }>(
        sql`SELECT id FROM conversations WHERE ${conversationNotInBlockedSetSql()}`,
      ),
    );
    expect(counted.map((r) => r.id)).toEqual([person.conversationId]);
  });

  it('refuses every write on a hidden conversation as if it did not exist', async () => {
    const page = await thread(BLOCKED);
    const messageId = uuidv7();
    const [user] = await withTenant(tenantId, (tx) => tx.select({ id: users.id }).from(users));
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
          sent_by_user_id, send_status, send_error, received_at)
        VALUES (${messageId}, ${tenantId}, now(), ${page.conversationId}, ${accountId}, 'outbound',
          'staff', 'webchat', 'text', 'Hello', ${uuidv7()}, ${user!.id}, 'failed', 'temporary', now())`),
    );
    const scope = { userId: user!.id, scope: all };
    const send = { userId: user!.id, send: all, queueReach: all };
    const writes: ((tx: Tx) => Promise<unknown>)[] = [
      (tx) => retryFailedMessage(tx, scope, { tenantId, messageId }),
      (tx) => markDone(tx, scope, page.conversationId),
      (tx) => findNoteTarget(tx, send, page.conversationId),
      (tx) => findAssignTarget(tx, scope, page.conversationId),
    ];
    for (const write of writes)
      await expect(withTenant(tenantId, write)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('counts and matches nothing that the lists do not show', async () => {
    const page = await thread(BLOCKED);
    const plain = await thread(null);
    await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`UPDATE conversations SET awaiting_reply_since = now()`);
      const card = DASHBOARD_CARD_SQL.unansweredChats(
        { permissions: { 'chat.view': all } } as never,
        uuidv7(),
        {
          slaMinutes: 10,
        } as never,
      );
      const { rows } = await tx.execute<{ json_build_object: { awaiting: number } }>(card!);
      expect(rows[0]!.json_build_object.awaiting).toBe(1);
      const { rows: open } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM conversations WHERE ${conversationNotInBlockedSetSql()}`,
      );
      expect(open.map((r) => r.id)).toEqual([plain.conversationId]);
      expect((await loadProfiles(tx)).map((p) => p.id)).toEqual([plain.customerId]);
      const parsed = parseSegmentFilter(1, {});
      if (!parsed.ok) throw new Error('FILTER_FIXTURE');
      expect(await candidateCustomerIds(tx, parsed.filter, accountId)).toEqual([plain.customerId]);
      expect(await isBlockedCustomer(tx, page.customerId)).toBe(true);
    });
  });
});
