// S3-11c: real ingest processor/handler and spa_app transactions; synthetic events, no Zalo.
import { setTimeout as delay } from 'node:timers/promises';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { inboundMessageSchema, zaloEventsStreamKey, type InboundMessage } from '@spamkt/shared';
import { branches, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { createIngestProcessor } from '../../src/modules/channel/inbound/ingest.js';
import { createMessageHandler } from '../../src/modules/chat/inbound/message-ingest.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const handler = createMessageHandler();
const ingest = createIngestProcessor({ message: handler });
async function fixture() {
  const tenantId = await createTestTenant('Inbound customer identities');
  const branchId = uuidv7();
  const createdBy = uuidv7();
  const accounts = await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx
      .insert(users)
      .values({ id: createdBy, tenantId, fullName: 'Owner', email: 'owner@example.vn' });
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const result = await createChannelAccount(
        tx,
        { tenantId, branchId, createdBy, kind: 'zalo_personal' },
        10,
      );
      if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
      ids.push(result.id);
    }
    return ids;
  });
  const read = async <R extends Record<string, unknown>>(query: SQL) =>
    withTenant(tenantId, async (tx) => (await tx.execute<R>(query)).rows);
  const event = (overrides: Partial<InboundMessage> = {}) =>
    inboundMessageSchema.parse({
      tenantId,
      channelAccountId: accounts[0],
      kind: 'zalo_personal',
      type: 'message',
      externalEventId: uuidv7(),
      threadType: 'user',
      threadId: 'uid-1',
      senderUid: 'uid-1',
      senderName: 'Lan',
      origin: 'customer',
      text: 'Hello',
      msgType: 'webchat',
      receivedAt: new Date().toISOString(),
      ...overrides,
    });
  const identity = async (accountId = accounts[0]!) => {
    const rows = await read<{ customerId: string; name: string | null; at: string }>(sql`
      SELECT customer_id AS "customerId", display_name AS name, updated_at::text AS at
      FROM customer_identities WHERE channel_account_id = ${accountId}`);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };
  return { tenantId, accounts, read, event, identity };
}
function record(event: InboundMessage) {
  return {
    tenantId: event.tenantId,
    channelAccountId: event.channelAccountId,
    streamKey: zaloEventsStreamKey(event.channelAccountId),
    id: `${Date.now()}-0`,
    streamAt: new Date(),
    appendId: uuidv7(),
    kind: 'event' as const,
    eventType: 'message' as const,
    rawAppendId: null,
    payload: event,
  };
}
async function receive(event: InboundMessage) {
  expect(await ingest(record(event))).toEqual({ kind: 'ack' });
}
async function merge(tx: Tx, kept: string, merged: string) {
  await tx.execute(
    sql`SELECT id FROM customers WHERE id IN (${kept}, ${merged}) ORDER BY id FOR UPDATE`,
  );
  await tx.execute(sql`UPDATE customers SET merged_into_id = ${kept}, merged_at = now(),
    version = version + 1 WHERE id = ${merged}`);
  await tx.execute(
    sql`UPDATE customer_identities SET customer_id = ${kept} WHERE customer_id = ${merged}`,
  );
  await tx.execute(
    sql`UPDATE conversations SET customer_id = ${kept} WHERE customer_id = ${merged}`,
  );
}
afterAll(closeDatabase);

describe('inbound customer identities (S3-11c)', () => {
  it('refreshes identity and profile names while preserving the staff name and search name', async () => {
    const f = await fixture();
    await receive(f.event());
    const { customerId } = await f.identity();
    await receive(f.event({ senderName: 'Lan Anh' }));
    expect((await f.identity()).name).toBe('Lan Anh');
    expect(await f.read(sql`SELECT display_name FROM customers WHERE id = ${customerId}`)).toEqual([
      { display_name: 'Lan Anh' },
    ]);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers
      SET full_name = 'Nguyễn Thị Lan' WHERE id = ${customerId}`),
    );
    await receive(f.event({ senderName: 'Lan Anh Nguyen' }));
    expect((await f.identity()).name).toBe('Lan Anh Nguyen');
    expect(
      await f.read(
        sql`SELECT display_name, full_name, name_fold FROM customers WHERE id = ${customerId}`,
      ),
    ).toEqual([
      { display_name: 'Lan Anh Nguyen', full_name: 'Nguyễn Thị Lan', name_fold: 'nguyen thi lan' },
    ]);
  });

  it('preserves the name from the other identity after an explicit merge', async () => {
    const f = await fixture();
    await receive(f.event());
    const kept = (await f.identity()).customerId;
    await receive(f.event({ channelAccountId: f.accounts[1]!, senderName: 'Other' }));
    const merged = (await f.identity(f.accounts[1])).customerId;
    await withTenant(f.tenantId, (tx) => merge(tx, kept, merged));
    await receive(f.event({ channelAccountId: f.accounts[1]!, senderName: 'Other New' }));
    expect((await f.identity(f.accounts[1])).name).toBe('Other New');
    expect(await f.read(sql`SELECT display_name FROM customers WHERE id = ${kept}`)).toEqual([
      { display_name: 'Lan' },
    ]);
  });

  it('does not update names or the identity timestamp for other_device or an unchanged name', async () => {
    const f = await fixture();
    await receive(f.event());
    const before = await f.identity();
    await receive(f.event({ origin: 'other_device', senderName: null }));
    await receive(f.event());
    expect(await f.identity()).toEqual(before);
    expect(
      await f.read(sql`SELECT display_name FROM customers WHERE id = ${before.customerId}`),
    ).toEqual([{ display_name: 'Lan' }]);
  });

  it.each([
    ['already named by a phone lookup', 'Lan'],
    ['still blank', null],
  ])('S35-01: fills a blank profile name when the identity is %s', async (_, identityName) => {
    const f = await fixture();
    const customerId = uuidv7();
    await withTenant(f.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, full_name, source)
        VALUES (${customerId}, ${f.tenantId}, 'Nguyễn Thị Lan', 'zalo')`);
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, channel_account_id, value, display_name)
        VALUES (${uuidv7()}, ${f.tenantId}, ${customerId}, 'zalo_uid', ${f.accounts[0]}, 'uid-1', ${identityName})`);
    });
    const before = await f.identity();
    await receive(f.event());
    const after = await f.identity();
    expect(after).toMatchObject({ customerId, name: 'Lan' });
    // An identity that already carries the name is not rewritten.
    if (identityName !== null) expect(after).toEqual(before);
    expect(
      await f.read(sql`SELECT display_name, full_name FROM customers WHERE id = ${customerId}`),
    ).toEqual([{ display_name: 'Lan', full_name: 'Nguyễn Thị Lan' }]);
  });

  it('Q-07: the same uid on two accounts creates two customers and never merges them', async () => {
    const f = await fixture();
    for (const channelAccountId of f.accounts) await receive(f.event({ channelAccountId }));
    const a = await f.identity();
    const b = await f.identity(f.accounts[1]);
    expect(a.customerId).not.toBe(b.customerId);
    expect(await f.read(sql`SELECT merged_into_id FROM customers`)).toEqual([
      { merged_into_id: null },
      { merged_into_id: null },
    ]);
  });

  it('creates a new thread on the kept customer after a committed merge', async () => {
    const f = await fixture();
    await receive(f.event());
    const merged = (await f.identity()).customerId;
    await receive(f.event({ channelAccountId: f.accounts[1]! }));
    const kept = (await f.identity(f.accounts[1])).customerId;
    await withTenant(f.tenantId, async (tx) => {
      // A second identity has not had a conversation yet.
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, channel_account_id, value, display_name)
        VALUES (${uuidv7()}, ${f.tenantId}, ${merged}, 'zalo_uid', ${f.accounts[0]}, 'new-thread', 'Lan')`);
      await merge(tx, kept, merged);
    });
    await receive(f.event({ threadId: 'new-thread' }));
    expect(
      await f.read(sql`SELECT customer_id FROM conversations WHERE thread_id = 'new-thread'`),
    ).toEqual([{ customer_id: kept }]);
  });

  it('waits for a held merge, follows its committed target and stores a replay exactly once', async () => {
    const f = await fixture();
    await receive(f.event());
    const merged = (await f.identity()).customerId;
    await receive(f.event({ channelAccountId: f.accounts[1]! }));
    const kept = (await f.identity(f.accounts[1])).customerId;
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO customer_identities
      (id, tenant_id, customer_id, kind, channel_account_id, value, display_name)
      VALUES (${uuidv7()}, ${f.tenantId}, ${merged}, 'zalo_uid', ${f.accounts[0]}, 'race-thread', 'Lan')`),
    );
    let release!: () => void;
    let holding!: () => void;
    let entered!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocker = withTenant(f.tenantId, async (tx) => {
      await merge(tx, kept, merged);
      holding();
      await released;
    });
    await held;
    const event = f.event({ threadId: 'race-thread' });
    const process = createIngestProcessor({
      message: async (...args) => {
        entered();
        await handler(...args);
      },
    });
    let finished = false;
    const pending = process(record(event)).finally(() => {
      finished = true;
    });
    try {
      await started;
      await delay(300);
      expect(finished).toBe(false);
      expect(
        await f.read(sql`SELECT id FROM conversations WHERE thread_id = 'race-thread'`),
      ).toEqual([]);
    } finally {
      release();
      await blocker;
      await pending;
    }
    expect(await pending).toEqual({ kind: 'ack' });
    await receive(event);
    expect(
      await f.read(sql`SELECT customer_id FROM conversations WHERE thread_id = 'race-thread'`),
    ).toEqual([{ customer_id: kept }]);
    expect(await f.read(sql`SELECT id FROM conversations WHERE customer_id = ${merged}`)).toEqual(
      [],
    );
    expect(
      await f.read(
        sql`SELECT count(*)::int AS n FROM messages WHERE zalo_msg_id = ${event.externalEventId}`,
      ),
    ).toEqual([{ n: 1 }]);
  });
});
