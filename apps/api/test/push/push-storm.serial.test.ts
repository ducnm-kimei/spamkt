// S3-20f (US-PUSH-03…05; permissions.md §7.1 item 2; CLAUDE.md invariants 1, 2, 4, 10): a push
// storm through the real pipeline (FakeChannel ingest, outbox relay, push Worker; only the
// transport is fake), with the storm limits read from the environment as in production
// (loadApiConfig: PUSH_USER_CAP=5, PUSH_USER_WINDOW_S=240, PUSH_COOLDOWN_S=60). After a reconnect,
// 40 catch-up messages push nobody; then 3 live messages on each of 12 conversations reach each
// recipient exactly 5 times (the cap), and the tenant's daily counters hold exactly the numbers the
// claim script implies. PUSH_USER_CAP=0 (the cap's kill switch) sends nothing. Serial: drains old
// outbox rows first; removes only this test's jobs and tenant keys (never FLUSH).
// PUSH_STORM_OUT=<file> writes the ledger (counts and the limits only: no id, endpoint or text).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import { QUEUE_PREFIX } from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PUSH_METRICS } from '../../src/modules/push/push-limits.js';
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

const STORM_ENV = { PUSH_USER_CAP: '5', PUSH_USER_WINDOW_S: '240', PUSH_COOLDOWN_S: '60' };
const workerConfig = (env: Record<string, string>) =>
  loadApiConfig({ ...process.env, NODE_ENV: 'test', APP_ROLE: 'worker', ...env });
const config = workerConfig(STORM_ENV);
const CATCH_UP = { conversations: 8, perConversation: 5 }; // 40 messages
const LIVE = { conversations: 12, perConversation: 3 }; // 36 messages

const h = harness();
const queue = new Queue('push', { connection: redisOptions(config.redis), prefix: QUEUE_PREFIX });
// Ingest also schedules delayed sla.check jobs (`reminder` queue): removed with the tenant's own.
const reminders = new Queue('reminder', {
  connection: redisOptions(config.redis),
  prefix: QUEUE_PREFIX,
});
let app: INestApplicationContext | undefined;
let t: PushTenant;
let f: IngestFixture;
const calls: { endpoint: string; conversationId: string }[] = [];
const transport: PushTransport = async (subscription, payload) => {
  const data = JSON.parse(payload) as { id: string };
  calls.push({ endpoint: subscription.endpoint, conversationId: data.id });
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
  t = await pushTenant(`storm-${Date.now()}`);
  const streams = createTestStreams(h.redis);
  await streams.register(t.accountQ1);
  const fake = new FakeChannel({ now: () => new Date() });
  f = { tenantId: t.tenantId, channelAccountId: t.accountQ1, kind: 'zalo_personal', streams, fake };
  await fake.start({ tenantId: f.tenantId, channelAccountId: f.channelAccountId, kind: f.kind });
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
    for (const row of await jobs('sla.check')) {
      await reminders.remove(relayJobId({ tenantId: t.tenantId, id: row.id }));
    }
    const keys = await tenantKeys(`spamkt:push:*${t.tenantId}*`);
    if (keys.length > 0) await h.redis.del(...keys);
  }
  await f?.streams.cleanup();
});
afterAll(async () => {
  await queue.close();
  await reminders.close();
  await h.cleanup();
  await closeOutboxRelay();
  await closeDatabase();
});

async function start(delivery = config.pushDelivery) {
  app = await createWorker(
    {
      ...config,
      push: {
        publicKey: 'synthetic-public-key',
        subject: 'mailto:test@example.vn',
        privateKey: () => 'synthetic-private-key',
      },
      pushDelivery: delivery,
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

async function tenantKeys(match: string): Promise<string[]> {
  const keys: string[] = [];
  const scan = h.redis.scanStream({ match, count: 1000 });
  for await (const batch of scan) keys.push(...(batch as string[]));
  return keys;
}

/** The jobs of this tenant of one type (outbox envelopes; default push.deliver). */
async function jobs(type: 'push.deliver' | 'sla.check' = 'push.deliver') {
  return withTenant(
    t.tenantId,
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`
      SELECT id FROM outbox_events WHERE event_type = 'queue.job'
        AND payload->>'type' = ${type}`)
      ).rows,
  );
}

/** Saved messages, published outbox rows and completed jobs, before asserting sends. */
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
    { timeout: 45_000, interval: 50 },
  );
}

/** The tenant's push counters (recordPushMetric, push-limits.ts: one hash per UTC day), summed. */
async function metrics(): Promise<Record<(typeof PUSH_METRICS)[number], number>> {
  const sum = Object.fromEntries(PUSH_METRICS.map((m) => [m, 0])) as Record<
    (typeof PUSH_METRICS)[number],
    number
  >;
  for (const key of await tenantKeys(`spamkt:push:metric:${t.tenantId}:*`)) {
    const hash = await h.redis.hgetall(key);
    for (const field of PUSH_METRICS) sum[field] += Number(hash[field] ?? 0);
  }
  return sum;
}

/** 3 live messages on each of 12 new threads, round-robin (claims interleave across threads). */
async function liveStorm(): Promise<void> {
  const threads = Array.from({ length: LIVE.conversations }, () => `storm-live-${uuidv7()}`);
  for (let round = 0; round < LIVE.perConversation; round++) {
    for (const threadId of threads) {
      await f.fake.inject(message(f, { threadId, delivery: 'live' }));
    }
  }
}

it('catch-up pushes nobody, then a live storm is held at the cap with exact counters', async () => {
  expect(config.pushDelivery).toMatchObject({ enabled: true, userCap: 5, userWindowS: 240 });
  expect(config.pushDelivery.cooldownS).toBe(60);
  const recipients = [
    await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]),
    await staffWithDevice(t, [{ loc: 'chain', role: 'owner' }]),
  ];
  const callsOf = (r: (typeof recipients)[number]) =>
    calls.filter((c) => c.endpoint === r.device.endpoint);
  await start();

  // (a) Reconnect, then the catch-up (delivery `history`): stored, never pushed (invariant 4).
  await f.fake.setState('disconnected', 'test');
  await f.fake.setState('connected');
  for (let c = 0; c < CATCH_UP.conversations; c++) {
    const threadId = `storm-history-${uuidv7()}`;
    for (let i = 0; i < CATCH_UP.perConversation; i++) {
      await f.fake.inject(message(f, { threadId, delivery: 'history' }));
    }
  }
  const catchUpMessages = CATCH_UP.conversations * CATCH_UP.perConversation;
  await settled(catchUpMessages, 0);
  expect(calls).toEqual([]);
  expect(await jobs()).toEqual([]);

  // (b) Right after: 36 live messages on 12 other conversations.
  const begun = Date.now();
  await liveStorm();
  const liveMessages = LIVE.conversations * LIVE.perConversation;
  await settled(catchUpMessages + liveMessages, liveMessages);
  // Every claim ran inside one cooldown (60 s) and one cap window (240 s): the numbers below hold.
  expect(Date.now() - begun).toBeLessThan(60_000);

  const perUser = recipients.map((r) => callsOf(r).length);
  expect(perUser).toEqual([5, 5]);
  for (const r of recipients) {
    expect(new Set(callsOf(r).map((c) => c.conversationId)).size).toBe(5);
  }
  // Each recipient is claimed once per job: 36 claims per user (12 conversations x 3). The claim
  // script (push-limits.ts CLAIM_SCRIPT, claimPush) checks the cooldown key FIRST, then the cap;
  // an `ok` sets the (user, conversation, chat) cooldown and counts toward the cap; a `capped`
  // claim sets NO cooldown; the cap window starts at the first claim and is never extended. So,
  // whatever the order of the jobs:
  //  - exactly 5 claims are `ok` (cap 5), each the FIRST claim of its conversation (a conversation
  //    whose first claim was `capped` stays capped: the count never goes down inside the window);
  //  - the 2 later claims of each of those 5 conversations hit its cooldown: 5 x 2 = 10 cooldown;
  //  - the 7 other conversations never get a cooldown (capped sets none): 7 x 3 = 21 capped.
  // 5 + 10 + 21 = 36 per user; 2 users: sent 10 (one device each), cooldown 20, capped 42.
  const perUserClaims = LIVE.conversations * LIVE.perConversation;
  const cap = config.pushDelivery.userCap;
  const okConversations = Math.min(cap, LIVE.conversations);
  const cooldownPerUser = okConversations * (LIVE.perConversation - 1);
  const cappedPerUser = (LIVE.conversations - okConversations) * LIVE.perConversation;
  expect(okConversations + cooldownPerUser + cappedPerUser).toBe(perUserClaims);
  expect([cooldownPerUser, cappedPerUser]).toEqual([10, 21]);
  const counted = await metrics();
  expect(counted).toMatchObject({
    sent: 10,
    failed: 0,
    skipped_cooldown: cooldownPerUser * recipients.length,
    skipped_cap: cappedPerUser * recipients.length,
  });

  const result = {
    catchUp: { messages: catchUpMessages, calls: 0 }, // asserted above: no call
    live: {
      messages: liveMessages,
      conversations: LIVE.conversations,
      perUser,
      sent: counted.sent,
      skippedCooldown: counted.skipped_cooldown,
      skippedCap: counted.skipped_cap,
    },
    config: {
      cap: config.pushDelivery.userCap,
      windowS: config.pushDelivery.userWindowS,
      cooldownS: config.pushDelivery.cooldownS,
    },
  };
  if (process.env.PUSH_STORM_OUT) {
    mkdirSync(dirname(process.env.PUSH_STORM_OUT), { recursive: true });
    writeFileSync(process.env.PUSH_STORM_OUT, `${JSON.stringify(result)}\n`);
  }
  console.log(`push-storm: ${JSON.stringify(result)}`);
}, 120_000);

it('PUSH_USER_CAP=0 (the cap kill switch): the same live storm sends nothing', async () => {
  const off = workerConfig({ ...STORM_ENV, PUSH_USER_CAP: '0' }).pushDelivery;
  expect(off).toMatchObject({ enabled: true, userCap: 0 });
  const recipients = [
    await staffWithDevice(t, [{ loc: 'q1', role: 'manager' }]),
    await staffWithDevice(t, [{ loc: 'chain', role: 'owner' }]),
  ];
  await start(off);
  await liveStorm();
  const liveMessages = LIVE.conversations * LIVE.perConversation;
  // The messages and their jobs still exist (nothing lost); the jobs complete without a send.
  await settled(liveMessages, liveMessages);
  expect(calls).toEqual([]);
  for (const r of recipients) {
    expect(calls.filter((c) => c.endpoint === r.device.endpoint)).toEqual([]);
  }
  expect(await metrics()).toMatchObject({ sent: 0, skipped_cooldown: 0, skipped_cap: 0 });
  expect(await tenantKeys(`spamkt:push:cap:${t.tenantId}:*`)).toEqual([]);
}, 120_000);
