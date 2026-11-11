// S3-16c; US-INB-14; brainstorm §3.3-3.5; CLAUDE.md invariants 1, 2, 4, 10: producer to consumer
// for real, as push-pipeline.serial.test.ts: the S3-16b ingest writes the mark and the sla.check
// job, the outbox relay publishes it to the `reminder` queue, the production registrations
// (WORKER_REGISTRATIONS) run it, and the branch manager gets an `sla` notification. Zalo through
// FakeChannel, push through a fake transport. Serial: old outbox rows are drained first; only this
// test's jobs, streams and tenant keys are removed (never FLUSH).
import type { INestApplicationContext } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import { QUEUE_PREFIX } from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PushTransport } from '../../src/modules/push/push-transport.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  closeOutboxRelay,
  openDatabase,
  openOutboxRelay,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import { relayJobId } from '../../src/platform/outbox/relay.js';
import {
  createWorker,
  startWorker,
  WORKER_REGISTRATIONS,
} from '../../src/platform/queue/worker.module.js';
import { harness, type IngestFixture, message } from '../support/core-ingest.js';
import { member, pushTenant, type PushTenant } from '../support/push-world.js';
import { createTestStreams } from '../support/zalo-stream.js';

const h = harness();
const config = loadApiConfig({ ...process.env, NODE_ENV: 'test', APP_ROLE: 'worker' });
const connection = { connection: redisOptions(config.redis), prefix: QUEUE_PREFIX };
const queues = { reminder: new Queue('reminder', connection), push: new Queue('push', connection) };
const transport: PushTransport = async () => ({ statusCode: 201 });
let app: INestApplicationContext | undefined;
let t: PushTenant | undefined;
let f: IngestFixture | undefined;

beforeEach(async () => {
  openDatabase();
  openOutboxRelay();
  for (;;) {
    const { claimed } = await relayBatch(100, async (events) => ({
      published: events.map((e) => e.id),
    }));
    if (claimed === 0) break;
  }
  t = await pushTenant(`sla-pipeline-${Date.now()}`);
  const streams = createTestStreams(h.redis);
  await streams.register(t.accountQ1);
  const fake = new FakeChannel({ now: () => new Date() });
  f = { tenantId: t.tenantId, channelAccountId: t.accountQ1, kind: 'zalo_personal', streams, fake };
  await fake.start({ tenantId: f.tenantId, channelAccountId: f.channelAccountId, kind: f.kind });
  fake.onEvent(async (event) => {
    await streams.appendEvent(f!, event, null);
  });
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  openDatabase();
  openOutboxRelay();
  if (t) {
    const tenantId = t.tenantId;
    const rows = await withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ id: string; type: string }>(sql`SELECT id::text AS id,
          payload->>'type' AS type FROM outbox_events WHERE event_type = 'queue.job'`);
      return rows;
    });
    for (const row of rows) {
      const queue = row.type === 'sla.check' ? queues.reminder : queues.push;
      await queue.remove(relayJobId({ tenantId, id: row.id }));
    }
    const keys: string[] = [];
    const scan = h.redis.scanStream({ match: `spamkt:push:*${tenantId}*`, count: 1000 });
    for await (const batch of scan) keys.push(...batch);
    if (keys.length > 0) await h.redis.del(...keys);
  }
  await f?.streams.cleanup();
});
afterAll(async () => {
  await queues.reminder.close();
  await queues.push.close();
  await h.cleanup();
  await closeOutboxRelay();
  await closeDatabase();
});

it('a live customer message 20 minutes old: the manager gets one sla notification', async () => {
  const manager = await member(t!, [{ loc: 'q1', role: 'manager' }]);
  app = await createWorker(
    {
      ...config,
      push: {
        publicKey: 'synthetic-public-key',
        subject: 'mailto:test@example.vn',
        privateKey: () => 'synthetic-private-key',
      },
      pushDelivery: { enabled: true, userCap: 100, userWindowS: 240, cooldownS: 60 },
    },
    createLogger('warn', h.destination),
    {
      ingest: true,
      ingestKeys: { indexKey: f!.streams.indexKey, deadLetterKey: f!.streams.deadLetterKey },
      registrations: WORKER_REGISTRATIONS,
      relay: { idleMs: 50 },
      push: { transport },
      destination: h.destination,
    },
  );
  await startWorker(app);
  const ts = new Date(Date.now() - 20 * 60_000).toISOString();
  await f!.fake.inject(message(f!, { delivery: 'live', ts }));
  await vi.waitFor(
    async () => {
      await withTenant(t!.tenantId, async (tx) => {
        const notes = await tx.execute<{ userId: string }>(sql`SELECT user_id::text AS "userId"
          FROM notifications WHERE kind = 'sla'`);
        expect(notes.rows.map((n) => n.userId)).toContain(manager.userId);
        const conv = await tx.execute<{ notified: boolean }>(sql`SELECT
            sla_notified_since IS NOT NULL
              AND sla_notified_since = awaiting_reply_since AS notified
          FROM conversations`);
        expect(conv.rows).toEqual([{ notified: true }]);
      });
    },
    { timeout: 15_000, interval: 100 },
  );
}, 30_000);
