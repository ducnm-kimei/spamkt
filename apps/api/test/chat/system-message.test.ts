import { JOB_EVENT_TYPE } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { queueSystemMessage } from '../../src/modules/chat/send/outbound.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
let tenantId: string;
let otherTenantId: string;
const branchId = uuidv7();
const userId = uuidv7();
beforeAll(async () => {
  tenantId = await createTestTenant(`System A ${uuidv7()}`);
  otherTenantId = await createTestTenant(`System B ${uuidv7()}`);
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: 'Owner',
      email: `${userId}@spa.vn`,
      status: 'active',
    });
  });
});

async function fixture(threadType = 'user', removed = false) {
  const conversationId = uuidv7();
  const customerId = uuidv7();
  const accountId = await withTenant(tenantId, async (tx) => {
    const account = await createChannelAccount(
      tx,
      { tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
      100,
    );
    if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
      VALUES (${customerId}, ${tenantId}, ${branchId}, 'zalo')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at,
        awaiting_reply_since)
      VALUES (${conversationId}, ${tenantId}, ${branchId}, ${account.id},
        ${threadType === 'user' ? customerId : null}, ${threadType}, ${uuidv7()}, 'open',
        now() - interval '1 hour', now() - interval '1 hour',
        ${threadType === 'user' ? sql`now() - interval '1 hour'` : sql`NULL`})`);
    await tx.execute(sql`UPDATE channel_accounts SET session_state = 'disconnected'
      WHERE id = ${account.id}`);
    if (removed)
      await tx.execute(sql`UPDATE channel_accounts SET lifecycle = 'removed',
      desired_state = 'stopped', removed_at = now() WHERE id = ${account.id}`);
    return account.id;
  });
  return { conversationId, customerId, accountId };
}
const queue = (conversationId: string, externalMessageId = uuidv7()) =>
  withTenant(tenantId, (tx) =>
    queueSystemMessage(tx, {
      tenantId,
      conversationId,
      externalMessageId,
      text: 'Booking confirmed',
    }),
  );

async function stored(conversationId: string) {
  return withTenant(tenantId, async (tx) => {
    const messages = await tx.execute(sql`SELECT id, origin, send_status, sent_by_user_id
      FROM messages WHERE conversation_id = ${conversationId}`);
    const jobs = await tx.execute<{ payload: Record<string, unknown> }>(sql`SELECT payload
      FROM outbox_events WHERE event_type = ${JOB_EVENT_TYPE}
        AND payload->>'type' = 'message.send' AND payload->'data'->>'messageId' IN
          (SELECT id::text FROM messages WHERE conversation_id = ${conversationId})`);
    return { messages: messages.rows, jobs: jobs.rows.map((r) => r.payload) };
  });
}

describe('queueSystemMessage', () => {
  it('queues once on an active disconnected account without assignment, SLA reply or status change', async () => {
    const f = await fixture();
    const key = uuidv7();
    const first = await queue(f.conversationId, key);
    expect(first.queued).toBe(true);
    if (!first.queued) throw new Error('EXPECTED_QUEUED');
    expect(first.row.message).toMatchObject({
      origin: 'system',
      sendStatus: 'queued',
      sentBy: null,
    });
    expect(await queue(f.conversationId, key)).toEqual({ queued: false, reason: 'replayed' });
    const data = await stored(f.conversationId);
    expect(data.messages).toEqual([
      expect.objectContaining({
        origin: 'system',
        send_status: 'queued',
        sent_by_user_id: null,
      }),
    ]);
    expect(data.jobs).toEqual([
      expect.objectContaining({
        channelAccountId: f.accountId,
        type: 'message.send',
        data: { messageId: first.row.message.id, priority: 'manual' },
      }),
    ]);
    await withTenant(tenantId, async (tx) => {
      const state = await tx.execute(sql`SELECT status, last_message_id,
          awaiting_reply_since IS NOT NULL AS waiting FROM conversations WHERE id = ${f.conversationId}`);
      expect(state.rows).toEqual([
        {
          status: 'open',
          last_message_id: first.row.message.id,
          waiting: true,
        },
      ]);
      expect(
        (
          await tx.execute(sql`SELECT 1 FROM customer_assignees
        WHERE customer_id = ${f.customerId}`)
        ).rows,
      ).toEqual([]);
      expect(
        (
          await tx.execute(sql`SELECT 1 FROM conversation_response_events
        WHERE conversation_id = ${f.conversationId}`)
        ).rows,
      ).toEqual([]);
    });
    await withTenant(otherTenantId, async (tx) => {
      expect(
        (
          await tx.execute(sql`SELECT 1 FROM messages
        WHERE id = ${first.row.message.id}`)
        ).rows,
      ).toEqual([]);
      expect((await tx.execute(sql`SELECT 1 FROM message_keys WHERE key = ${key}`)).rows).toEqual(
        [],
      );
    });
  });
  it.each([
    ['group', false, 'not_one_to_one'],
    ['user', true, 'channel_removed'],
  ] as const)('refuses %s removed=%s', async (type, removed, reason) => {
    const f = await fixture(type, removed);
    expect(await queue(f.conversationId)).toEqual({ queued: false, reason });
    expect(await stored(f.conversationId)).toEqual({ messages: [], jobs: [] });
  });
  it('returns not_found for a missing conversation', async () => {
    expect(await queue(uuidv7())).toEqual({ queued: false, reason: 'not_found' });
  });
});
