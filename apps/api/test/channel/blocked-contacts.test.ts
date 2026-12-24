// Platform block of Zalo system accounts (packages/shared blocked-contacts.ts): no outbound write,
// campaign audience or campaign send may reach a contact whose globalId is blocked. Real spa_app
// transactions under RLS.
import { PLATFORM_BLOCKED_GLOBAL_IDS, parseSegmentFilter } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import {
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
import { matchingCustomerIds } from '../../src/modules/campaign/segment-preview.repository.js';
import {
  queueCampaignMessage,
  queueSystemMessage,
} from '../../src/modules/chat/send/outbound.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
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
async function thread(globalId: string | null) {
  const customerId = uuidv7();
  const conversationId = uuidv7();
  const uid = `uid-${uuidv7()}`;
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${tenantId}, 'zalo')`);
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
});
