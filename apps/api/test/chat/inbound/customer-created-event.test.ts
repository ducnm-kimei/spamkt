import { sql } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import { messageHandler } from '../../../src/modules/chat/inbound/message-ingest.js';
import { events, harness, message } from '../../support/core-ingest.js';

const h = harness();
afterEach(() => h.stop());
afterAll(async () => {
  try {
    await h.cleanup();
  } finally {
    await closeDatabase();
  }
});

async function customerEvents(tenantId: string) {
  return withTenant(tenantId, (tx) =>
    tx.execute<{ payload: Record<string, unknown> }>(sql`
      SELECT payload FROM outbox_events
      WHERE event_type = 'customer.created' ORDER BY id`),
  ).then((result) => result.rows);
}

describe('customer.created from inbound Zalo ingest', () => {
  it('emits once for a new uid across redelivery and later messages', async () => {
    const f = await h.fixture();
    const first = message(f);
    await f.fake.inject(first);
    await f.fake.inject(first);
    await f.fake.inject(
      message(f, {
        senderUid: first.senderUid,
        threadId: first.threadId,
      }),
    );
    const outcome = h.consume(f);
    await h.drained(f, outcome, 3);
    expect(await customerEvents(f.tenantId)).toHaveLength(1);
    expect((await customerEvents(f.tenantId))[0]!.payload).toMatchObject({
      source: 'zalo',
      customerId: expect.any(String),
    });
    expect(
      (await events(f)).filter((event) => event.event_type === 'message.received'),
    ).toHaveLength(2);
  });

  it('emits for a new uid from an other-device echo', async () => {
    const f = await h.fixture();
    await f.fake.inject(message(f, { origin: 'other_device', senderName: null }));
    const outcome = h.consume(f);
    await h.drained(f, outcome, 1);
    expect((await customerEvents(f.tenantId))[0]!.payload.source).toBe('zalo');
  });

  it('rolls back the event on ingest failure and emits it on retry', async () => {
    const f = await h.fixture();
    await f.fake.inject(message(f));
    let allow = false;
    const outcome = h.consume(f, {
      message: async (...args) => {
        await messageHandler(...args);
        if (!allow) throw new Error('SIMULATED_DEATH');
      },
    });
    await vi.waitFor(async () => {
      expect(outcome).toContain('retry');
      expect(await customerEvents(f.tenantId)).toHaveLength(0);
    });
    allow = true;
    await h.drained(f, outcome, 1);
    expect(await customerEvents(f.tenantId)).toHaveLength(1);
  });
});
