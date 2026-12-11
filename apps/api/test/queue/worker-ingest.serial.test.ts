import { sql } from 'drizzle-orm';
import { afterAll, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  openDatabase,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import { createWorker, startWorker } from '../../src/platform/queue/worker.module.js';
import { CoreStreamConsumer } from '../../src/modules/channel/inbound/core-consumer.js';
import { harness, message } from '../support/core-ingest.js';

// The relay touches every tenant's outbox: this file must run alone.
const h = harness();
afterAll(async () => {
  try {
    await h.cleanup();
  } finally {
    await closeDatabase();
  }
});
it.each([false, true])(
  'stops ingest before the pool closes, including quit failure: %s',
  async (failStop) => {
    const f = await h.fixture();
    const b = await h.fixture();
    const m = message(f);
    for (let i = 0; i < 3; i++) await f.fake.inject(m);
    const original = CoreStreamConsumer.prototype.stop;
    let stoppedWithPoolOpen = false;
    const stop = vi.spyOn(CoreStreamConsumer.prototype, 'stop').mockImplementation(async function (
      this: CoreStreamConsumer,
    ) {
      await original.call(this);
      await withTenant(f.tenantId, (tx) => tx.execute(sql`SELECT 1`));
      stoppedWithPoolOpen = true;
      if (failStop)
        throw Object.assign(new Error('TEST_QUIT_FAILED'), { code: 'TEST_QUIT_FAILED' });
    });
    const config = loadApiConfig({
      ...process.env,
      NODE_ENV: 'test',
      APP_ROLE: 'worker',
      LOG_LEVEL: 'debug',
      // Shutdown order is under test, not the inline profile wait (S15-09).
      ZALO_PROFILE_INLINE_WAIT_MS: '0',
    });
    const app = await createWorker(config, createLogger('debug', h.destination), {
      registrations: [],
      destination: h.destination,
      ingestKeys: {
        indexKey: f.streams.indexKey,
        deadLetterKey: f.streams.deadLetterKey,
      },
      relay: { idleMs: 20, backoffMs: [20, 20] },
    });
    try {
      await startWorker(app); // ingest defaults to true
      await vi.waitFor(async () => {
        const rows = await withTenant(
          f.tenantId,
          async (tx) =>
            (
              await tx.execute<{ id: string }>(sql`
        SELECT id FROM messages WHERE channel_account_id = ${f.channelAccountId}`)
            ).rows,
        );
        expect(rows).toHaveLength(1);
      });
      await f.streams.appendEvent(
        { ...f, tenantId: b.tenantId },
        { ...m, tenantId: b.tenantId },
        null,
      );
      await vi.waitFor(async () => expect(await h.redis.xlen(f.streams.deadLetterKey)).toBe(1));
      for (const tenantId of [f.tenantId, b.tenantId]) {
        await withTenant(tenantId, async (tx) => {
          const rows = (
            await tx.execute(
              sql`SELECT id FROM messages WHERE channel_account_id = ${f.channelAccountId}`,
            )
          ).rows;
          expect(rows).toHaveLength(tenantId === f.tenantId ? 1 : 0);
          expect(
            (
              await tx.execute(
                sql`SELECT id FROM channel_events_raw WHERE channel_account_id = ${f.channelAccountId}`,
              )
            ).rows,
          ).toHaveLength(0);
        });
      }
    } finally {
      try {
        await app.close();
      } finally {
        stop.mockRestore();
      }
    }
    expect(stoppedWithPoolOpen).toBe(true);
    if (failStop) expect(h.logs.join('')).toContain('INGEST_STOP_FAILED');
    expect(h.logs.join('')).toContain('ingest.stopped');
    expect(h.logs.join('').lastIndexOf('ingest.stopped')).toBeLessThan(
      h.logs.join('').lastIndexOf('worker.stopped'),
    );
    await expect(withTenant(f.tenantId, async () => undefined)).rejects.toMatchObject({
      code: 'DB_CLOSED',
    });
    for (const secret of [m.text!, m.senderName!, m.senderUid!])
      expect(h.logs.join('')).not.toContain(secret);
    await expect(relayBatch(1, async () => ({ published: [] }))).rejects.toMatchObject({
      code: 'RELAY_CLOSED',
    });
    openDatabase();
  },
);
