// S3-15d2 (US-PUSH-03,05; brainstorm §3.7,10; invariants 1,4,7,10): real ingest,
// outbox relay and push Worker; only the external transport is fake. Serial: drain old outbox
// rows first; assert and remove only this test's jobs, endpoints and tenant keys (never FLUSH).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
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
import { createWorker, startWorker } from '../../src/platform/queue/worker.module.js';
import { harness, message, type IngestFixture } from '../support/core-ingest.js';
import { pushTenant, staffWithDevice, type PushTenant } from '../support/push-world.js';
import { createTestStreams } from '../support/zalo-stream.js';

const h = harness();
const config = loadApiConfig({ ...process.env, NODE_ENV: 'test', APP_ROLE: 'worker' });
const queue = new Queue('push', { connection: redisOptions(config.redis), prefix: QUEUE_PREFIX });
let app: INestApplicationContext | undefined;
let t: PushTenant;
let f: IngestFixture;
const calls: { endpoint: string; conversationId: string; at: number }[] = [];
const transport: PushTransport = async (subscription, payload) => {
  const at = Date.now();
  const data = JSON.parse(payload) as { id: string };
  calls.push({ endpoint: subscription.endpoint, conversationId: data.id, at });
  return { statusCode: 201 };
};
beforeEach(async () => {
  openDatabase();
  openOutboxRelay();
  for (;;) {
    const { claimed } = await relayBatch(100, async (events) => ({
      published: events.map((e) => e.id),
    }));
    if (claimed === 0) break;
  }
  calls.length = 0;
  t = await pushTenant(`pipeline-${Date.now()}`);
  const streams = createTestStreams(h.redis);
  await streams.register(t.accountQ1);
  const fake = new FakeChannel({ now: () => new Date() });
  f = { tenantId: t.tenantId, channelAccountId: t.accountQ1, kind: 'zalo_personal', streams, fake };
  await fake.start({
    tenantId: f.tenantId,
    channelAccountId: f.channelAccountId,
    kind: f.kind,
  });
  fake.onEvent(async (event) => {
    await streams.appendEvent(f, event, null);
  });
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  openDatabase();
  openOutboxRelay();
  if (t) {
    for (const row of await jobs()) {
      await queue.remove(relayJobId({ tenantId: t.tenantId, id: row.id }));
    }
    const keys: string[] = [];
    const scan = h.redis.scanStream({ match: `spamkt:push:*${t.tenantId}*`, count: 1000 });
    for await (const batch of scan) keys.push(...batch);
    if (keys.length > 0) await h.redis.del(...keys);
  }
  await f?.streams.cleanup();
});
afterAll(async () => {
  await queue.close();
  await h.cleanup();
  await closeOutboxRelay();
  await closeDatabase();
});
async function start(enabled = true) {
  app = await createWorker(
    {
      ...config,
      push: {
        publicKey: 'synthetic-public-key',
        subject: 'mailto:test@example.vn',
        privateKey: () => 'synthetic-private-key',
      },
      pushDelivery: { enabled, userCap: 100, userWindowS: 240, cooldownS: 60 },
    },
    createLogger('warn', h.destination),
    {
      ingest: true,
      ingestKeys: { indexKey: f.streams.indexKey, deadLetterKey: f.streams.deadLetterKey },
      registrations: [],
      relay: { idleMs: 50 },
      push: { transport },
      destination: h.destination,
    },
  );
  await startWorker(app);
}
async function jobs() {
  return withTenant(
    t.tenantId,
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`
      SELECT id FROM outbox_events WHERE event_type = 'queue.job'
        AND payload->>'type' = 'push.deliver'`)
      ).rows,
  );
}
/** Wait for saved messages, published outbox rows and completed jobs before asserting sends. */
async function settled(n: number, expectedJobs: number) {
  await vi.waitFor(
    async () => {
      await withTenant(t.tenantId, async (tx) => {
        expect((await tx.execute(sql`SELECT id FROM messages`)).rows).toHaveLength(n);
        expect(
          (await tx.execute(sql`SELECT id FROM outbox_events WHERE published_at IS NULL`)).rows,
        ).toEqual([]);
      });
      const rows = await jobs();
      expect(rows).toHaveLength(expectedJobs);
      for (const row of rows) {
        const job = await queue.getJob(relayJobId({ tenantId: t.tenantId, id: row.id }));
        expect(await job?.getState()).toBe('completed');
      }
    },
    { timeout: 20_000, interval: 50 },
  );
}

it('50 catch-up messages after reconnect create no push jobs or transport calls', async () => {
  const recipient = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
  await start();
  await f.fake.setState('disconnected', 'test');
  await f.fake.setState('connected');
  for (let i = 0; i < 50; i++) await f.fake.inject(message(f, { delivery: 'history' }));
  await settled(50, 0);
  expect(calls.filter((c) => c.endpoint === recipient.device.endpoint)).toEqual([]);
}, 30_000);

it('20 live messages within one minute deliver exactly once to each recipient', async () => {
  const recipients = [
    await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]),
    await staffWithDevice(t, [{ loc: 'chain', role: 'owner' }]),
  ];
  await start();
  const begun = Date.now();
  const threadId = 'one-live-thread';
  for (let i = 0; i < 20; i++) await f.fake.inject(message(f, { threadId, delivery: 'live' }));
  await settled(20, 20);
  expect(Date.now() - begun).toBeLessThan(60_000);
  expect(
    recipients.map((r) => calls.filter((c) => c.endpoint === r.device.endpoint).length),
  ).toEqual([1, 1]);
}, 30_000);

it('p95 receivedAt to transport is below 5000 ms for 30 live conversations', async () => {
  const recipient = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
  await start();
  for (let i = 0; i < 30; i++) await f.fake.inject(message(f, { delivery: 'live' }));
  await settled(30, 30);
  const own = calls.filter((c) => c.endpoint === recipient.device.endpoint);
  expect(own).toHaveLength(30);
  expect(new Set(own.map((c) => c.conversationId)).size).toBe(30);
  const received = await withTenant(
    t.tenantId,
    async (tx) =>
      (
        await tx.execute<{ conversationId: string; receivedAt: string }>(sql`
      SELECT conversation_id AS "conversationId", received_at::text AS "receivedAt" FROM messages`)
      ).rows,
  );
  const samples = received
    .map((m) => {
      const call = own.find((c) => c.conversationId === m.conversationId)!;
      return call.at - Date.parse(m.receivedAt);
    })
    .sort((a, b) => a - b);
  const result = {
    n: samples.length,
    p50: samples[Math.ceil(samples.length * 0.5) - 1]!,
    p95: samples[Math.ceil(samples.length * 0.95) - 1]!,
    max: samples.at(-1)!,
  };
  if (process.env.PUSH_P95_OUT) {
    mkdirSync(dirname(process.env.PUSH_P95_OUT), { recursive: true });
    writeFileSync(process.env.PUSH_P95_OUT, `${JSON.stringify(result)}\n`);
  }
  console.log(`push-p95: ${JSON.stringify(result)}`);
  expect(samples[0]).toBeGreaterThanOrEqual(0);
  expect(result.p95).toBeLessThan(5000);
}, 30_000);

it('the kill switch preserves live messages while preventing transport calls', async () => {
  const recipient = await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]);
  await start(false);
  await f.fake.inject(message(f, { delivery: 'live' }));
  await settled(1, 1);
  expect(calls.filter((c) => c.endpoint === recipient.device.endpoint)).toEqual([]);
}, 30_000);
