// S2-19c (CLAUDE.md invariants 4, 6, 7, 10): guarantees of the per-account send queue end to end on
// the Compose Postgres and Valkey, with the fake gateway of send-processor.serial.test.ts (copied
// here: that file is unchanged). A burst of manual and campaign sends against small limits (order,
// an hourly cap re-imposed by an override, capped rows kept `queued`; A16: no bulk share), the
// "no bypass" invariant checked on the rows (every staff/campaign outbound row has exactly one
// message.send queue.job and the gateway saw only those), and the three round-3 review findings
// of #462. No gateway, no Zalo: FakeChannel only. A serial file: the relay claims the pending
// outbox rows of every tenant. Redis keys are test-owned (random account ids) and removed after
// each test; never KEYS or FLUSH.
import { Writable } from 'node:stream';
import type { INestApplicationContext } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import {
  inboundMessageSchema,
  QUEUE_PREFIX,
  SEND_PRIORITY,
  type SendCommand,
  type SendResult,
  sendQueueName,
  sendResultSchema,
  ZALO_CORE_GROUP,
  ZALO_SEND_CLAIM_CORE,
  ZALO_SEND_CLAIM_GATEWAY,
  zaloEventsStreamKey,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
  type ZaloSendRequest,
  zaloSendRequestSchema,
} from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { eventually } from '@spamkt/shared/testing/eventually';
import { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import {
  accountOfTenant,
  createChannelAccount,
} from '../../src/modules/channel/channel-account.repository.js';
import {
  CoreStreamConsumer,
  createIngestLogger,
} from '../../src/modules/channel/inbound/core-consumer.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { createIngestProcessor } from '../../src/modules/channel/inbound/ingest.js';
import { createMessageHandler } from '../../src/modules/chat/inbound/message-ingest.js';
import {
  queueOutboundMessage,
  retryFailedMessage,
  type SendAccess,
} from '../../src/modules/chat/send/outbound.repository.js';
import { type ScopeAccess, verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import {
  type ApiConfig,
  loadApiConfig,
  redisOptions,
} from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  closeOutboxRelay,
  openDatabase,
  openOutboxRelay,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import { relayJobId } from '../../src/platform/outbox/relay.js';
import { enqueue, verifyAccount } from '../../src/platform/queue/index.js';
import {
  createWorker,
  SEND_QUEUES_KEY,
  startWorker,
} from '../../src/platform/queue/worker.module.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { createTestStreams } from '../support/zalo-stream.js';

const env = { ...process.env, NODE_ENV: 'test', APP_ROLE: 'worker', LOG_LEVEL: 'debug' };
const config: ApiConfig = loadApiConfig(env);
const redis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
redis.on('error', () => {
  /* Awaited commands report failures. */
});
const TIMING = { acceptMs: 300, resultMs: 900 };
const LONG = 60_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// Every log line of every worker and consumer of this file: never a text or a thread id.
let raw = '';
const destination = new Writable({
  write(chunk: Buffer, _encoding, done) {
    raw += chunk.toString();
    done();
  },
});
const secrets: string[] = [];

const streams = createTestStreams(redis);
const consumers: CoreStreamConsumer[] = [];
const gateways: { stop(): Promise<void> }[] = [];
const queues: Queue[] = [];
const keys = new Set<string>();
const members = new Set<string>();
let app: INestApplicationContext | undefined;

/** Publishes nothing: marks every pending row of every tenant (this file runs alone). */
async function drain(): Promise<void> {
  for (;;) {
    const { claimed } = await relayBatch(100, async (events) => ({
      published: events.map((e) => e.id),
    }));
    if (claimed === 0) return;
  }
}
async function stopWorker(): Promise<void> {
  const current = app;
  app = undefined;
  if (!current) return;
  await current.close(); // closes both pools: reopened for the rest of the file
  openDatabase();
  openOutboxRelay();
}
async function startSendWorker(limits: Record<string, number> = {}) {
  await stopWorker();
  app = await createWorker(config, createLogger('debug', destination), {
    ingest: false,
    registrations: [],
    send: { limits, timing: TIMING },
    relay: { idleMs: 50, backoffMs: [50, 200] },
    destination,
  });
  await startWorker(app);
}

beforeAll(() => openOutboxRelay());
beforeEach(drain);
afterEach(async () => {
  await stopWorker();
  for (const g of gateways.splice(0)) await g.stop();
  for (const c of consumers.splice(0)) await c.stop();
  for (const q of queues.splice(0)) {
    await q.obliterate({ force: true }).catch(() => undefined);
    await q.close();
  }
  if (keys.size) await redis.del(...keys);
  keys.clear();
  if (members.size) await redis.srem(SEND_QUEUES_KEY, ...members);
  members.clear();
  for (const secret of secrets) expect(raw).not.toContain(secret);
});
afterAll(async () => {
  await streams.cleanup();
  redis.disconnect();
  await closeOutboxRelay();
  await closeDatabase();
});

/** The core limiter keys of an account (send-rate.ts): test-owned, deleted to open the limiter. */
const rateKey = (accountId: string, set: 'all' | 'bulk' | 'next') =>
  `spamkt:send-rate:${accountId}:${set}`;

/** A tenant with a branch, an owner user and one Zalo account (active). */
async function bareAccount() {
  const tenantId = await createTestTenant(`Send queue ${uuidv7()}`);
  const branchId = uuidv7();
  const userId = uuidv7();
  const accountId = await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: `Owner ${userId}`,
      email: `${userId}@example.vn`,
    });
    const kind = 'zalo_personal' as const;
    const made = await createChannelAccount(tx, { tenantId, branchId, createdBy: userId, kind }, 1);
    if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    await tx.execute(
      sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${made.id}`,
    );
    return made.id;
  });
  const queue = new Queue(sendQueueName(accountId), {
    connection: redisOptions(config.redis),
    prefix: QUEUE_PREFIX,
  });
  queues.push(queue);
  members.add(sendQueueName(accountId));
  for (const set of ['all', 'bulk', 'next'] as const) keys.add(rateKey(accountId, set));
  keys.add(zaloSendCommandKey(accountId));
  keys.add(`${QUEUE_PREFIX}:${sendQueueName(accountId)}:limiter`); // BullMQ's, if obliterate left it
  return { tenantId, branchId, userId, accountId, queue };
}

/** An account with a FakeChannel whose events reach the core ingest, and one customer thread. */
async function fixture() {
  const base = await bareAccount();
  const scope = {
    tenantId: base.tenantId,
    channelAccountId: base.accountId,
    kind: 'zalo_personal' as const,
  };
  await streams.register(base.accountId);
  const fake = new FakeChannel({ echo: 'after_result', now: () => new Date() });
  await fake.start(scope);
  fake.onEvent(async (event) => {
    if (event.type !== 'message') return;
    const rawRef = await streams.appendRaw(scope, {
      listener: 'message',
      payload: { data: { msgId: event.externalEventId } },
    });
    await streams.appendEvent(scope, event, rawRef);
  });
  const outcomes = consume();
  const threadId = `uid-${uuidv7()}`;
  secrets.push(threadId);
  await fake.inject(
    inboundMessageSchema.parse({
      type: 'message',
      ...scope,
      externalEventId: uuidv7(),
      cliMsgId: null,
      threadType: 'user',
      threadId,
      senderUid: threadId,
      senderName: `name-${uuidv7()}`,
      direction: 'inbound',
      origin: 'customer',
      msgType: 'webchat',
      text: `hello-${uuidv7()}`,
      ts: new Date(Date.now() - 60_000).toISOString(),
      receivedAt: new Date().toISOString(),
      quoteMsgId: null,
      attachment: null,
      externalMessageId: null,
    }),
  );
  await drained(base.accountId, outcomes, 1);
  const conversationId = await withTenant(base.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(
      sql`SELECT id FROM conversations WHERE channel_account_id = ${base.accountId}`,
    );
    return rows[0]!.id;
  });
  return { ...base, fake, outcomes, conversationId, threadId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function consume() {
  const process = createIngestProcessor({
    message: createMessageHandler(createIngestLogger('debug', destination)),
  });
  const outcomes: string[] = [];
  const consumer = new CoreStreamConsumer({
    connect: () => new Redis(redisOptions(config.redis)),
    logger: createIngestLogger('debug', destination),
    process: async (record) => {
      const result = await process(record);
      outcomes.push(result.kind);
      return result;
    },
    options: {
      indexKey: streams.indexKey,
      deadLetterKey: streams.deadLetterKey,
      consumer: `core:${uuidv7()}`,
      blockMs: 20,
      claimIdleMs: 30,
      discoverMs: 40,
      maxAttempts: 20,
    },
  });
  consumers.push(consumer);
  consumer.start();
  return outcomes;
}
async function drained(accountId: string, outcomes: string[], count: number) {
  await eventually(async () => {
    expect(outcomes.filter((o) => o === 'ack').length).toBeGreaterThanOrEqual(count);
    const pending = (await redis.xpending(zaloEventsStreamKey(accountId), ZALO_CORE_GROUP)) as [
      number,
    ];
    expect(pending[0]).toBe(0);
  });
}

const access = (userId: string): ScopeAccess => ({
  userId,
  scope: verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
});
// S3-06a: the send's access (chat.send `all`, no queue reach) and its audit writer.
const sendAccess = (userId: string): SendAccess => ({
  userId,
  send: access(userId).scope!,
  queueReach: undefined,
});
const audit = new AuditWriter();
type Sent = { id: string; externalMessageId: string };
function ownKeys(f: Fixture, externalMessageId: string) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    keys.add(zaloSendClaimKey(f.accountId, externalMessageId, attempt));
    keys.add(zaloSendReplyKey(f.accountId, externalMessageId, attempt));
  }
}
/** A staff message through the S2-14a repository: `queued` + its manual send job (outbox). */
async function send(f: Fixture): Promise<Sent> {
  const text = `Hen chi 15h nhe ${uuidv7()}`;
  secrets.push(text);
  const externalMessageId = uuidv7();
  const { row } = await withTenant(f.tenantId, (tx) =>
    queueOutboundMessage(
      tx,
      sendAccess(f.userId),
      {
        tenantId: f.tenantId,
        userId: f.userId,
        conversationId: f.conversationId,
        externalMessageId,
        text,
      },
      audit,
    ),
  );
  ownKeys(f, externalMessageId);
  return { id: row.message.id, externalMessageId };
}
/** A campaign message (no staff user) with its campaign-priority send job (the old file's path:
 * no campaign module writes these yet). */
async function campaign(f: Fixture): Promise<Sent> {
  const id = uuidv7();
  const externalMessageId = uuidv7();
  const text = `Uu dai ${uuidv7()}`;
  secrets.push(text);
  const sentAt = new Date().toISOString();
  await withTenant(f.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
        send_status, received_at)
      VALUES (${id}, current_setting('app.tenant_id')::uuid, ${sentAt}, ${f.conversationId},
        ${f.accountId}, 'outbound', 'campaign', 'webchat', 'text', ${text}, ${externalMessageId},
        'queued', ${sentAt})`);
    await tx.execute(sql`INSERT INTO message_keys (id, tenant_id, channel_account_id, kind,
        conversation_id, key, message_id, message_sent_at)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${f.accountId},
        'external_message_id', NULL, ${externalMessageId}, ${id}, ${sentAt})`);
    const ref = await verifyAccount(tx, f.accountId, accountOfTenant);
    const data = { messageId: id, priority: 'campaign' };
    await enqueue(tx, { tenantId: f.tenantId, type: 'message.send', version: 1, data }, ref);
  });
  ownKeys(f, externalMessageId);
  return { id, externalMessageId };
}

type Reply = SendResult | 'silent';
/** The fake gateway of one account: pops, claims `gateway` (NX) like the real one, then replies.
 * `commands` is its ledger, in arrival order. */
function gateway(f: Fixture, script: (request: ZaloSendRequest, n: number) => Promise<Reply>) {
  const conn = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: null });
  conn.on('error', () => undefined);
  const commands: ZaloSendRequest[] = [];
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const popped = await conn.brpop(zaloSendCommandKey(f.accountId), 1).catch(() => null);
      if (!popped) continue;
      const request = zaloSendRequestSchema.parse(JSON.parse(popped[1]));
      const { externalMessageId } = request.command;
      const claim = zaloSendClaimKey(f.accountId, externalMessageId, request.attempt);
      if ((await redis.set(claim, ZALO_SEND_CLAIM_GATEWAY, 'EX', 600, 'NX')) !== 'OK') continue;
      commands.push(request);
      const reply = await script(request, commands.length);
      if (reply === 'silent') continue;
      const box = zaloSendReplyKey(f.accountId, externalMessageId, request.attempt);
      await redis.set(box, JSON.stringify(reply), 'EX', 600);
    }
  })();
  const handle = {
    commands,
    async stop() {
      stopped = true;
      await loop;
      conn.disconnect();
    },
  };
  gateways.push(handle);
  return handle;
}
const viaFake = (f: Fixture) => (request: ZaloSendRequest) => f.fake.send(request.command);
const failure = (command: SendCommand, error: string, retryable = true): SendResult =>
  sendResultSchema.parse({
    status: 'failed',
    tenantId: command.tenantId,
    channelAccountId: command.channelAccountId,
    externalMessageId: command.externalMessageId,
    error,
    retryable,
  });

async function row(f: Fixture, id: string) {
  return withTenant(f.tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      status: string;
      error: string | null;
      attempts: number;
    }>(sql`SELECT send_status AS status, send_error AS error, send_attempts AS attempts
        FROM messages WHERE id = ${id}`);
    const found = rows[0]!;
    return { ...found, attempts: Number(found.attempts) };
  });
}
async function statusEvents(f: Fixture, id: string) {
  return withTenant(f.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ payload: { status: string; error: string | null } }>(
      sql`SELECT payload FROM outbox_events WHERE event_type = 'message.status_changed'
        AND payload->>'messageId' = ${id} ORDER BY id`,
    );
    return rows.map((r) => r.payload);
  });
}
/** The BullMQ job of a message's send job (relayJobId of its outbox row). */
async function jobOf(f: Fixture, messageId: string) {
  const eventId = await withTenant(f.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->'data'->>'messageId' = ${messageId}
      ORDER BY id DESC LIMIT 1`);
    return rows[0]!.id;
  });
  return eventually(async () => {
    const job = await f.queue.getJob(relayJobId({ tenantId: f.tenantId, id: eventId }));
    expect(job).toBeDefined();
    return job!;
  });
}
/** Adds a message's send job straight to BullMQ as if added `ageMs` ago (the relay must not). */
async function addAged(f: Fixture, messageId: string, ageMs: number, priority: number) {
  const envelope = await withTenant(f.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string; payload: Record<string, unknown> }>(sql`SELECT
      id, payload FROM outbox_events WHERE event_type = 'queue.job'
      AND payload->'data'->>'messageId' = ${messageId}`);
    return rows[0]!;
  });
  await drain();
  const job = await f.queue.add('message.send', envelope.payload, {
    jobId: relayJobId({ tenantId: f.tenantId, id: envelope.id }),
    priority,
    attempts: 1,
    timestamp: Date.now() - ageMs,
  });
  await redis.sadd(SEND_QUEUES_KEY, sendQueueName(f.accountId)); // found at start (discovery)
  return job;
}
async function redisNow() {
  const [s, us] = await redis.time();
  return Number(s) * 1000 + Math.floor(Number(us) / 1000);
}
/** `count` sends in `:all` half an hour ago: under `sendsPerHour: count` (an override, A16) the
 * next start waits about 30 minutes. */
async function fillHour(f: Fixture, count: number) {
  const now = await redisNow();
  const seeded = Array.from({ length: count }, (_, i) => [
    now - 30 * MINUTE + i * 1000,
    `seed-all-${i}`,
  ]);
  await redis.zadd(rateKey(f.accountId, 'all'), ...seeded.flat());
}
/** Opens the core limiter of the account: its sets and its gap are test-owned. */
const openLimiter = (f: Fixture) =>
  redis.del(
    rateKey(f.accountId, 'all'),
    rateKey(f.accountId, 'bulk'),
    rateKey(f.accountId, 'next'),
  );

/**
 * Invariant 6, checked on the rows (no bypass, dynamic): every staff/campaign outbound row of the
 * account has exactly one `message.send` queue.job outbox row carrying its id, and the fake gateway
 * received only those messages, each attempt at most once; a `sent` row exactly once. `exact`: the
 * gateway received every one of them.
 */
async function queuedOnce(f: Fixture, commands: readonly ZaloSendRequest[], exact = false) {
  const rows = await withTenant(f.tenantId, async (tx) => {
    const { rows: found } = await tx.execute<{
      id: string;
      externalMessageId: string;
      status: string;
      jobs: number | string;
    }>(sql`SELECT m.id::text AS "id", m.external_message_id::text AS "externalMessageId",
        m.send_status AS "status",
        (SELECT count(*) FROM outbox_events o WHERE o.event_type = 'queue.job'
          AND o.payload->>'type' = 'message.send'
          AND o.payload->'data'->>'messageId' = m.id::text) AS "jobs"
      FROM messages m WHERE m.channel_account_id = ${f.accountId}
        AND m.direction = 'outbound' AND m.origin IN ('staff', 'campaign')`);
    return found;
  });
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) expect(Number(r.jobs), `queue.job rows of ${r.id}`).toBe(1);
  const known = new Set(rows.map((r) => r.externalMessageId.toLowerCase()));
  const received = commands.map((c) => c.command.externalMessageId.toLowerCase());
  for (const id of received) expect(known.has(id), `unknown command ${id}`).toBe(true);
  const attempts = commands.map((c) => `${c.command.externalMessageId.toLowerCase()}:${c.attempt}`);
  expect(new Set(attempts).size).toBe(attempts.length);
  for (const r of rows.filter((x) => x.status === 'sent')) {
    const ext = r.externalMessageId.toLowerCase();
    expect(
      received.filter((id) => id === ext),
      `commands of ${r.id}`,
    ).toHaveLength(1);
  }
  if (exact) expect([...new Set(received)].sort()).toEqual([...known].sort());
}

describe('send queue: a burst against small limits (invariant 6)', () => {
  // sendsPerHour 6: an hourly cap re-imposed by an override (A16: no bulk share, so campaigns may
  // take any slot the manual sends leave). The gap (2 s + jitter) is skipped by the fake gateway
  // before each reply, as skipGap does.
  const LIMITS = { sendsPerHour: 6 };
  const CAP = 6;
  const BURST_MS = 60_000;

  it(
    'manual sends go first, the cap holds, capped rows wait; all sent once after',
    async () => {
      const f = await fixture();
      const gw = gateway(f, async (request) => {
        await redis.del(rateKey(f.accountId, 'next'));
        return f.fake.send(request.command);
      });
      const campaigns: Sent[] = [];
      for (let i = 0; i < 5; i += 1) campaigns.push(await campaign(f));
      const manuals: Sent[] = [];
      for (let i = 0; i < 4; i += 1) manuals.push(await send(f));
      // Closed while the relay queues all nine (the outbox rows exist before the worker starts).
      await redis.set(rateKey(f.accountId, 'next'), (await redisNow()) + 3_000, 'PX', MINUTE);
      await startSendWorker(LIMITS);
      for (const m of [...campaigns, ...manuals]) await jobOf(f, m.id);

      // Barrier: the cap refused a start, so the queue is rate-limited for about an hour (the
      // opening gate above is 3 s): nothing more can reach the gateway until it is opened.
      await vi.waitFor(
        async () => expect(await f.queue.getRateLimitTtl()).toBeGreaterThan(10 * MINUTE),
        { timeout: BURST_MS, interval: 200 },
      );
      const ext = (list: Sent[]) => list.map((m) => m.externalMessageId);
      const arrived = () => gw.commands.map((c) => c.command.externalMessageId);
      expect(arrived()).toHaveLength(CAP);
      // Every pending manual reached the gateway before any campaign, in the order they were added.
      expect(arrived()).toEqual([...ext(manuals), ...ext(campaigns.slice(0, CAP - 4))]);
      expect(await redis.zcard(rateKey(f.accountId, 'all'))).toBe(CAP);
      expect(await redis.zcard(rateKey(f.accountId, 'bulk'))).toBe(0); // never written (A16)
      for (const m of [...manuals, ...campaigns.slice(0, 2)])
        await eventually(async () => expect((await row(f, m.id)).status).toBe('sent'));
      // Capped: still queued, never failed, no attempt spent, the job still waiting.
      for (const c of campaigns.slice(2)) {
        expect(await row(f, c.id)).toMatchObject({ status: 'queued', error: null, attempts: 0 });
        const job = await jobOf(f, c.id);
        // Sent back by the limiter (RateLimitError) right after the barrier: never active again.
        await eventually(async () =>
          expect(['wait', 'waiting', 'prioritized']).toContain(await job.getState()),
        );
        expect((await f.queue.getJob(job.id!))?.attemptsMade).toBe(0);
      }

      // Opening the cap: a fresh worker, the core limiter keys and the queue's rate limit removed.
      await stopWorker();
      await openLimiter(f);
      await f.queue.removeRateLimitKey();
      await startSendWorker(LIMITS);
      await vi.waitFor(
        async () => {
          for (const c of campaigns) expect((await row(f, c.id)).status).toBe('sent');
        },
        { timeout: BURST_MS, interval: 200 },
      );
      expect(arrived()).toEqual([...ext(manuals), ...ext(campaigns)]);
      expect(new Set(arrived()).size).toBe(9);
      expect(gw.commands.every((c) => c.attempt === 0)).toBe(true);
      await queuedOnce(f, gw.commands, true);
    },
    3 * LONG,
  );
});

describe('send queue: #462 review round 3', () => {
  it.each([
    ['13 h', 13 * HOUR],
    ['25 h', 25 * HOUR],
  ] as const)(
    '(a) a never-claimed campaign that waited %s on the limiter is neither unknown nor failed',
    async (_name, ageMs) => {
      const f = await fixture();
      const gw = gateway(f, viaFake(f));
      const c = await campaign(f);
      await fillHour(f, 6);
      const job = await addAged(f, c.id, ageMs, SEND_PRIORITY.campaign);
      await startSendWorker({ sendsPerHour: 6 });
      // The re-imposed hourly cap sends it back to wait (the queue is rate-limited for about half
      // an hour): still queued, no attempt, nothing pushed.
      await vi.waitFor(
        async () => expect(await f.queue.getRateLimitTtl()).toBeGreaterThan(10 * MINUTE),
        { timeout: LONG / 2, interval: 200 },
      );
      await eventually(async () =>
        expect(['wait', 'waiting', 'prioritized', 'delayed']).toContain(await job.getState()),
      );
      expect(await row(f, c.id)).toMatchObject({ status: 'queued', error: null, attempts: 0 });
      expect((await f.queue.getJob(job.id!))?.attemptsMade).toBe(0);
      expect(gw.commands).toHaveLength(0);
      // Opening the cap: the core limiter keys and the queue's rate limit removed, a fresh worker.
      await stopWorker();
      await openLimiter(f);
      await f.queue.removeRateLimitKey();
      if ((await job.getState()) === 'delayed') await job.promote();
      await startSendWorker();
      await eventually(async () =>
        expect(await row(f, c.id)).toMatchObject({ status: 'sent', error: null, attempts: 1 }),
      );
      expect(gw.commands.map((cmd) => cmd.attempt)).toEqual([0]);
      expect(await statusEvents(f, c.id)).toEqual([
        expect.objectContaining({ status: 'sent', error: null }),
      ]);
      await queuedOnce(f, gw.commands, true);
    },
    LONG,
  );

  it(
    '(b) an attempt the core fenced is failed and retryable, not unknown, and frees its slot',
    async () => {
      const f = await fixture();
      const gw = gateway(f, viaFake(f));
      const m = await send(f); // its outbox row waits for the relay (no worker yet)
      // The fifth automatic attempt (index 4) was claimed in the database, then fenced by the core
      // (claim `core`: the gateway can never take it), and its run died before the decision.
      await withTenant(f.tenantId, (tx) =>
        tx.execute(sql`UPDATE messages SET send_attempts = 5, send_error = 'unknown'
          WHERE id = ${m.id}`),
      );
      await redis.set(
        zaloSendClaimKey(f.accountId, m.externalMessageId, 4),
        ZALO_SEND_CLAIM_CORE,
        'EX',
        600,
      );
      const member = `${m.externalMessageId}:4`;
      await redis.zadd(rateKey(f.accountId, 'all'), await redisNow(), member);
      await startSendWorker();
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({
          status: 'failed',
          error: 'not_connected',
          attempts: 5,
        }),
      );
      expect(await redis.zscore(rateKey(f.accountId, 'all'), member)).toBeNull(); // slot freed
      expect(gw.commands).toHaveLength(0);
      expect(await statusEvents(f, m.id)).toEqual([
        expect.objectContaining({ status: 'failed', error: 'not_connected' }),
      ]);
      // Retryable: the staff retry accepts it (rolled back, so no second job is written).
      const probe = new Error('ROLLBACK_PROBE');
      await expect(
        withTenant(f.tenantId, async (tx) => {
          await retryFailedMessage(tx, access(f.userId), {
            tenantId: f.tenantId,
            messageId: m.id,
          });
          throw probe;
        }),
      ).rejects.toBe(probe);
      await queuedOnce(f, gw.commands);
    },
    LONG,
  );

  /** Holds the row lock of a message (FOR UPDATE) until released: each write of that row by the
   * processor then fails on statement_timeout, as a database that stopped answering would. Busy
   * (pg_sleep) so idle_in_transaction_session_timeout never ends it. */
  function holdRow(f: Fixture, id: string) {
    let released = false;
    let locked: () => void = () => undefined;
    const acquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const held = withTenant(f.tenantId, async (tx) => {
      await tx.execute(sql`SELECT id FROM messages WHERE id = ${id} FOR UPDATE`);
      locked();
      while (!released) await tx.execute(sql`SELECT pg_sleep(0.2)`);
    });
    return {
      ready: Promise.race([acquired, held]),
      async release() {
        released = true;
        await held;
      },
    };
  }
  // Four writes of the row each wait for statement_timeout (15 s): the three tries of the decision
  // and the last unknown, about a minute.
  const SETTLE_WAIT_MS = 180_000;

  it(
    '(c) the final result write failing past SETTLE_MAX_MS never leaves the row queued in flight',
    async () => {
      const f = await fixture();
      const m = await send(f);
      const holds: ReturnType<typeof holdRow>[] = [];
      const gw = gateway(f, async (request) => {
        const hold = holdRow(f, m.id); // after the claim committed: only the decision writes fail
        holds.push(hold);
        await hold.ready;
        return failure(request.command, 'temporary');
      });
      try {
        // A day and an hour old (never claimed): its first attempt goes out, the window is over,
        // so `temporary` is final, and that write cannot happen.
        const job = await addAged(f, m.id, 25 * HOUR, SEND_PRIORITY.manual);
        await startSendWorker();
        await eventually(() => expect(gw.commands).toHaveLength(1));
        const state = await vi.waitFor(
          async () => {
            const current = await job.getState();
            expect(['delayed', 'completed', 'failed']).toContain(current);
            return current;
          },
          { timeout: SETTLE_WAIT_MS, interval: 500 },
        );
        for (const hold of holds) await hold.release();
        // The job may wait to settle later, but it must not end with the row `queued`.
        if (state === 'delayed') await job.promote();
        await eventually(async () =>
          expect(await row(f, m.id)).toMatchObject({
            status: 'unknown',
            error: 'unknown',
            attempts: 1,
          }),
        );
        expect(gw.commands.map((c) => c.attempt)).toEqual([0]);
        expect(await statusEvents(f, m.id)).toEqual([
          expect.objectContaining({ status: 'unknown', error: 'unknown' }),
        ]);
        await queuedOnce(f, gw.commands);
      } finally {
        for (const hold of holds) await hold.release(); // idempotent: never leave the lock held
      }
    },
    SETTLE_WAIT_MS + 2 * LONG,
  );
});
