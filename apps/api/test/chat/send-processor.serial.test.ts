// S2-14c: the per-account send processor end to end on the Compose Postgres and Valkey: API repository
// -> outbox -> relay (relayOwnership(accountOfTenant)) -> send-<account> (BullMQ) -> core limiter ->
// command path -> a fake gateway written in this test (BRPOP, claim, reply or deliberately not; its
// sends go through FakeChannel, whose echoes reach the core ingest). No gateway, no Zalo (invariant
// 10). A serial file: the relay claims the pending outbox rows of every tenant. Redis keys are
// test-owned (random account ids): queues obliterated, limiter / command / claim / reply keys and
// SEND_QUEUES_KEY members removed after each test; never KEYS or FLUSH.
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import type { INestApplicationContext } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import {
  inboundMessageSchema,
  QUEUE_PREFIX,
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
  zaloSendMediaKey,
  zaloSendReplyKey,
  type ZaloSendRequest,
  zaloSendRequestSchema,
} from '@spamkt/shared';
import { FakeChannel, type FakeEchoOrder } from '@spamkt/shared/testing';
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
  queueOutboundImage,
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
import {
  OUTBOX_DEAD_INDEX,
  OUTBOX_DEAD_LETTER,
  relayJobId,
} from '../../src/platform/outbox/relay.js';
import { enqueue, verifyAccount } from '../../src/platform/queue/index.js';
import {
  createWorker,
  SEND_QUEUES_KEY,
  startWorker,
} from '../../src/platform/queue/worker.module.js';
import { PNG_1X1 } from '../support/images.js';
import { mediaStorageFixture } from '../support/media-storage.js';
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

// Every log line of every worker and consumer of this file: never a text or a thread id.
let raw = '';
const destination = new Writable({
  write(chunk: Buffer, _encoding, done) {
    raw += chunk.toString();
    done();
  },
});
const secrets: string[] = [];
const tenants: string[] = [];

const streams = createTestStreams(redis);
const { storage: mediaStorage, client: s3Client } = mediaStorageFixture();
const consumers: CoreStreamConsumer[] = [];
const gateways: { stop(): Promise<void> }[] = [];
const queues: Queue[] = [];
const keys = new Set<string>();
const members = new Set<string>();
const deadIds: string[] = [];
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
  const entries = (await redis.xrange(OUTBOX_DEAD_LETTER, '-', '+'))
    .filter(([, fields]) => deadIds.includes(fields[fields.indexOf('event_id') + 1] ?? ''))
    .map(([id]) => id);
  if (entries.length) await redis.xdel(OUTBOX_DEAD_LETTER, ...entries);
  if (deadIds.length) await redis.hdel(OUTBOX_DEAD_INDEX, ...deadIds);
  await streams.cleanup();
  s3Client.destroy();
  redis.disconnect();
  await closeOutboxRelay();
  await closeDatabase();
});

/** A tenant with a branch, an owner user and one Zalo account (active). */
async function bareAccount() {
  const tenantId = await createTestTenant(`Send ${uuidv7()}`);
  tenants.push(tenantId);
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
  for (const k of ['all', 'bulk', 'next']) keys.add(`spamkt:send-rate:${accountId}:${k}`);
  keys.add(zaloSendCommandKey(accountId));
  return { tenantId, branchId, userId, accountId, queue };
}

/** An account with a FakeChannel whose events reach the core ingest, and one customer thread. */
async function fixture(echo: FakeEchoOrder = 'after_result') {
  const base = await bareAccount();
  const scope = {
    tenantId: base.tenantId,
    channelAccountId: base.accountId,
    kind: 'zalo_personal' as const,
  };
  await streams.register(base.accountId);
  const fake = new FakeChannel({ echo, now: () => new Date() });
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
/** A staff message through the S2-14a repository: `queued` + its manual send job (outbox). */
async function send(f: Fixture) {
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
  for (let attempt = 0; attempt < 10; attempt += 1) {
    keys.add(zaloSendClaimKey(f.accountId, externalMessageId, attempt));
    keys.add(zaloSendReplyKey(f.accountId, externalMessageId, attempt));
  }
  return { id: row.message.id, externalMessageId, text };
}
/** A core-generated send without a staff user, with its matching priority. */
async function campaign(f: Fixture, origin: 'campaign' | 'system' = 'campaign') {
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
        ${f.accountId}, 'outbound', ${origin}, 'webchat', 'text', ${text}, ${externalMessageId},
        'queued', ${sentAt})`);
    await tx.execute(sql`INSERT INTO message_keys (id, tenant_id, channel_account_id, kind,
        conversation_id, key, message_id, message_sent_at)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${f.accountId},
        'external_message_id', NULL, ${externalMessageId}, ${id}, ${sentAt})`);
    const ref = await verifyAccount(tx, f.accountId, accountOfTenant);
    const data = { messageId: id, priority: origin === 'system' ? 'manual' : 'campaign' };
    await enqueue(tx, { tenantId: f.tenantId, type: 'message.send', version: 1, data }, ref);
  });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    keys.add(zaloSendClaimKey(f.accountId, externalMessageId, attempt));
    keys.add(zaloSendReplyKey(f.accountId, externalMessageId, attempt));
  }
  return { id, externalMessageId, text };
}

type Reply = SendResult | 'silent';
/** The fake gateway of one account: pops, claims `gateway` (NX) like the real one, then replies. */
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
const failure = (
  command: SendCommand,
  error: string,
  retryable = true,
  sdkCode?: number,
): SendResult =>
  sendResultSchema.parse({
    status: 'failed',
    tenantId: command.tenantId,
    channelAccountId: command.channelAccountId,
    externalMessageId: command.externalMessageId,
    error,
    retryable,
    sdkCode,
  });

async function row(f: Fixture, id: string) {
  return withTenant(f.tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      status: string;
      error: string | null;
      attempts: number;
      zaloMsgId: string | null;
    }>(sql`SELECT send_status AS status, send_error AS error, send_attempts AS attempts,
        zalo_msg_id AS "zaloMsgId" FROM messages WHERE id = ${id}`);
    return rows[0]!;
  });
}
/** S35-02: the stored SDK code of the last failed attempt. */
async function sdkCodeOf(f: Fixture, id: string) {
  return withTenant(f.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ code: number | null }>(
      sql`SELECT send_sdk_code AS code FROM messages WHERE id = ${id}`,
    );
    return rows[0]!.code;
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
/** The BullMQ job of a message's latest send job (relayJobId of its outbox row). */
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
/** Lets the next start go now: the gap of the previous one (`:next`) is test-owned. */
const skipGap = (f: Fixture) => redis.del(`spamkt:send-rate:${f.accountId}:next`);
async function redisNow() {
  const [s, us] = await redis.time();
  return Number(s) * 1000 + Math.floor(Number(us) / 1000);
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const removeAccount = (f: { tenantId: string; accountId: string }) =>
  withTenant(f.tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
      removed_at = now() WHERE id = ${f.accountId}`),
  );

/** A queued staff image through the repository, with its stored object uploaded first. */
async function sendImage(f: Fixture, storeObject = true) {
  const externalMessageId = uuidv7();
  const messageId = uuidv7();
  const sentAt = new Date().toISOString();
  const attachmentId = uuidv7();
  const storageKey = mediaStorage.mediaKey(f.tenantId, sentAt, messageId, attachmentId);
  if (storeObject) await mediaStorage.putObject(f.tenantId, storageKey, PNG_1X1, 'image/png');
  await withTenant(f.tenantId, (tx) =>
    queueOutboundImage(
      tx,
      sendAccess(f.userId),
      {
        tenantId: f.tenantId,
        userId: f.userId,
        conversationId: f.conversationId,
        externalMessageId,
        messageId,
        sentAt,
        attachment: {
          id: attachmentId,
          storageKey,
          mimeType: 'image/png',
          sizeBytes: PNG_1X1.byteLength,
          width: 1,
          height: 1,
        },
      },
      audit,
    ),
  );
  keys.add(zaloSendMediaKey(f.tenantId, f.accountId, externalMessageId));
  for (let attempt = 0; attempt < 10; attempt += 1) {
    keys.add(zaloSendClaimKey(f.accountId, externalMessageId, attempt));
    keys.add(zaloSendReplyKey(f.accountId, externalMessageId, attempt));
  }
  return { id: messageId, externalMessageId, storageKey };
}

describe('send processor: outbound image staging', () => {
  it('stages the stored bytes in Redis, sends the image descriptor and settles sent', async () => {
    const f = await fixture();
    const gw = gateway(f, viaFake(f));
    const m = await sendImage(f);
    try {
      await startSendWorker();
      await eventually(async () => expect((await row(f, m.id)).status).toBe('sent'));
      expect(gw.commands).toHaveLength(1);
      expect(gw.commands[0]!.command.content).toEqual({
        type: 'image',
        mimeType: 'image/png',
        sizeBytes: PNG_1X1.byteLength,
        sha256: createHash('sha256').update(PNG_1X1).digest('hex'),
      });
      const staged = await redis.getBuffer(
        zaloSendMediaKey(f.tenantId, f.accountId, m.externalMessageId),
      );
      expect(staged === null ? null : new Uint8Array(staged)).toEqual(new Uint8Array(PNG_1X1));
      expect(
        await redis.ttl(zaloSendMediaKey(f.tenantId, f.accountId, m.externalMessageId)),
      ).toBeGreaterThan(0);
    } finally {
      await mediaStorage.deleteObject(f.tenantId, m.storageKey).catch(() => undefined);
    }
  });

  it('retries without a provider call when the stored image cannot be read', async () => {
    const f = await fixture();
    const gw = gateway(f, viaFake(f));
    const m = await sendImage(f, false);
    await startSendWorker();
    await eventually(async () =>
      expect(await row(f, m.id)).toMatchObject({
        status: 'queued',
        error: 'temporary',
        attempts: 1,
      }),
    );
    expect(gw.commands).toHaveLength(0);
    expect(
      await redis.getBuffer(zaloSendMediaKey(f.tenantId, f.accountId, m.externalMessageId)),
    ).toBeNull();
  });
});

describe('send processor: results', () => {
  it.each(['before_result', 'after_result'] as const)(
    'system uses staff wire origin and manual priority, retaining system after echo %s',
    async (order) => {
      const f = await fixture(order);
      const gw = gateway(f, viaFake(f));
      const m = await campaign(f, 'system');
      await startSendWorker();
      await eventually(async () => expect((await row(f, m.id)).status).toBe('sent'));
      if (order === 'after_result') await f.fake.flushEchoes();
      await drained(f.accountId, f.outcomes, 2);
      expect(gw.commands).toHaveLength(1);
      expect(gw.commands[0]!.command).toMatchObject({ origin: 'staff', priority: 'manual' });
      const rows = await withTenant(
        f.tenantId,
        async (tx) =>
          (
            await tx.execute(sql`SELECT id, origin, zalo_msg_id FROM messages
          WHERE channel_account_id = ${f.accountId} AND origin <> 'customer'
              AND merged_into_id IS NULL`)
          ).rows,
      );
      expect(rows).toEqual([{ id: m.id, origin: 'system', zalo_msg_id: 'fake-msg-1' }]);
    },
    LONG,
  );

  it.each(['before_result', 'after_result'] as const)(
    'sent (echo %s): one command, row sent with its Zalo id, one status event, one message',
    async (order) => {
      const f = await fixture(order);
      const gw = gateway(f, viaFake(f));
      await startSendWorker();
      const m = await send(f);
      await eventually(async () => expect((await row(f, m.id)).status).toBe('sent'));
      if (order === 'after_result') await f.fake.flushEchoes();
      await drained(f.accountId, f.outcomes, 2);
      expect(gw.commands).toHaveLength(1);
      expect(gw.commands[0]).toMatchObject({ attempt: 0, command: { priority: 'manual' } });
      expect(await row(f, m.id)).toMatchObject({ attempts: 1, zaloMsgId: 'fake-msg-1' });
      expect(await statusEvents(f, m.id)).toEqual([
        expect.objectContaining({ status: 'sent', error: null }),
      ]);
      await eventually(async () => {
        const visible = await withTenant(f.tenantId, async (tx) => {
          const { rows } = await tx.execute(sql`SELECT id FROM messages
            WHERE channel_account_id = ${f.accountId} AND origin <> 'customer'
              AND merged_into_id IS NULL`);
          return rows;
        });
        expect(visible).toHaveLength(1);
      });
    },
    LONG,
  );

  it(
    'temporary is retried with a new attempt; after 5 it fails and the API retry works',
    async () => {
      const f = await fixture();
      const gw = gateway(f, async (request, n) =>
        n <= 5 ? failure(request.command, 'temporary') : f.fake.send(request.command),
      );
      await startSendWorker();
      const m = await send(f);
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const job = await jobOf(f, m.id);
        await eventually(async () => {
          expect(await row(f, m.id)).toMatchObject({
            status: 'queued',
            error: 'temporary',
            attempts: attempt,
          });
          expect(await job.getState()).toBe('delayed');
        });
        await skipGap(f);
        await job.promote();
      }
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({
          status: 'failed',
          error: 'temporary',
          attempts: 5,
        }),
      );
      expect(gw.commands.map((c) => c.attempt)).toEqual([0, 1, 2, 3, 4]);
      expect(await statusEvents(f, m.id)).toEqual([
        expect.objectContaining({ status: 'failed', error: 'temporary' }),
      ]);
      await skipGap(f);
      await withTenant(f.tenantId, (tx) =>
        retryFailedMessage(tx, access(f.userId), { tenantId: f.tenantId, messageId: m.id }),
      );
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({ status: 'sent', attempts: 6 }),
      );
      expect(gw.commands.map((c) => c.attempt)).toEqual([0, 1, 2, 3, 4, 5]);
    },
    LONG,
  );

  it(
    'the SDK code of a retry is stored, then cleared by the claim of the next attempt (S35-02)',
    async () => {
      const f = await fixture();
      let id = '';
      const inFlight: (number | null)[] = [];
      const gw = gateway(f, async (request, n) => {
        if (n === 1) return failure(request.command, 'temporary', true, 216);
        inFlight.push(await sdkCodeOf(f, id)); // claimed, not answered yet
        return failure(request.command, 'blocked', false);
      });
      await startSendWorker();
      const m = await send(f);
      id = m.id;
      const job = await jobOf(f, m.id);
      await eventually(async () => {
        expect(await row(f, m.id)).toMatchObject({ status: 'queued', error: 'temporary' });
        expect(await job.getState()).toBe('delayed');
      });
      expect(await sdkCodeOf(f, m.id)).toBe(216);
      await skipGap(f);
      await job.promote();
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({ status: 'failed', error: 'blocked' }),
      );
      expect(gw.commands.map((c) => c.attempt)).toEqual([0, 1]);
      expect(inFlight).toEqual([null]);
      expect(await sdkCodeOf(f, m.id)).toBeNull();
    },
    LONG,
  );

  it(
    'blocked fails at once: one command, one status event',
    async () => {
      const f = await fixture();
      const gw = gateway(f, async (request) => failure(request.command, 'blocked', false));
      await startSendWorker();
      const m = await send(f);
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({
          status: 'failed',
          error: 'blocked',
          attempts: 1,
        }),
      );
      await pause(500);
      expect(gw.commands).toHaveLength(1);
      expect(await statusEvents(f, m.id)).toEqual([
        expect.objectContaining({ status: 'failed', error: 'blocked' }),
      ]);
    },
    LONG,
  );

  it.each(['failed unknown', 'claimed, never answered'] as const)(
    'unknown (%s) is final: a re-delivered job sends nothing; the echo lifts it to sent',
    async (variant) => {
      const f = await fixture();
      const gw = gateway(f, async (request) => {
        if (variant === 'failed unknown') return failure(request.command, 'unknown', false, 216);
        await f.fake.send(request.command); // it went out, but the reply never comes back
        return 'silent';
      });
      await startSendWorker();
      const m = await send(f);
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({ status: 'unknown', error: 'unknown' }),
      );
      const job = await jobOf(f, m.id);
      await eventually(async () => expect(await job.getState()).toBe('completed'));
      // Re-delivery (as after a stalled job): the same envelope under a new job id.
      const again = await f.queue.add('message.send', job.data, { jobId: uuidv7(), priority: 1 });
      await eventually(async () => expect(await again.getState()).toBe('completed'));
      await pause(500);
      expect(gw.commands).toHaveLength(1);
      expect(await row(f, m.id)).toMatchObject({
        status: 'unknown',
        error: 'unknown',
        attempts: 1,
      });
      expect(await sdkCodeOf(f, m.id)).toBe(variant === 'failed unknown' ? 216 : null);
      expect(await statusEvents(f, m.id)).toEqual([
        expect.objectContaining({ status: 'unknown', error: 'unknown' }),
      ]);
      if (variant === 'claimed, never answered') {
        await f.fake.emitCorrelatedEcho(gw.commands[0]!.command, 'fake-msg-1');
        await eventually(async () => expect((await row(f, m.id)).status).toBe('sent'));
        expect((await statusEvents(f, m.id)).map((e) => e.status)).toEqual(['unknown', 'sent']);
      }
    },
    LONG,
  );

  it(
    'nobody takes the command: fenced (core), retried as a new attempt, never sent twice',
    async () => {
      const f = await fixture();
      await startSendWorker();
      const m = await send(f);
      const job = await jobOf(f, m.id);
      await eventually(async () => {
        expect(await row(f, m.id)).toMatchObject({
          status: 'queued',
          error: 'not_connected',
          attempts: 1,
        });
        expect(await job.getState()).toBe('delayed');
      });
      expect(await redis.get(zaloSendClaimKey(f.accountId, m.externalMessageId, 0))).toBe(
        ZALO_SEND_CLAIM_CORE,
      );
      expect(await redis.llen(zaloSendCommandKey(f.accountId))).toBe(0);
      const gw = gateway(f, viaFake(f));
      await skipGap(f);
      await job.promote();
      await eventually(async () => expect((await row(f, m.id)).status).toBe('sent'));
      expect(gw.commands.map((c) => c.attempt)).toEqual([1]);
    },
    LONG,
  );
});

/** What a run that died after its claim leaves: attempt 0 claimed, no decision (IN_FLIGHT). */
const claimedNoDecision = (f: Fixture, id: string) =>
  withTenant(f.tenantId, (tx) =>
    tx.execute(sql`UPDATE messages SET send_attempts = 1, send_error = 'unknown' WHERE id = ${id}`),
  );
/** The envelope that run pushed for attempt 0 (as gateway-client builds it). */
const pushAttemptZero = (f: Fixture, m: { externalMessageId: string; text: string }) =>
  redis.lpush(
    zaloSendCommandKey(f.accountId),
    JSON.stringify(
      zaloSendRequestSchema.parse({
        version: 1,
        attempt: 0,
        notAfter: Date.now() + 60_000,
        command: {
          tenantId: f.tenantId,
          channelAccountId: f.accountId,
          externalMessageId: m.externalMessageId,
          origin: 'staff',
          priority: 'manual',
          threadType: 'user',
          threadId: f.threadId,
          content: { type: 'text', text: m.text },
          quoteMsgId: null,
        },
      }),
    ),
  );
/** The queue.job outbox row of a message: its id and envelope. */
async function envelopeOf(f: Fixture, messageId: string) {
  return withTenant(f.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string; payload: Record<string, unknown> }>(sql`SELECT
      id, payload FROM outbox_events WHERE event_type = 'queue.job'
      AND payload->'data'->>'messageId' = ${messageId}`);
    return rows[0]!;
  });
}

describe('send processor: a re-delivered job after a crash mid-send (invariant 4, #63)', () => {
  it(
    'claimed by the gateway, never answered, worker died: settled as unknown, one command ever',
    async () => {
      const f = await fixture();
      const gw = gateway(f, async () => 'silent');
      const m = await send(f); // its outbox row waits for the relay (no worker yet)
      await claimedNoDecision(f, m.id);
      await pushAttemptZero(f, m);
      await eventually(() => expect(gw.commands).toHaveLength(1)); // claimed `gateway`, silent
      await startSendWorker(); // the re-delivery: the same message, attempt 0 still in flight
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({
          status: 'unknown',
          error: 'unknown',
          attempts: 1,
        }),
      );
      await pause(1_000);
      expect(gw.commands).toHaveLength(1);
      expect(gw.commands.map((c) => c.attempt)).toEqual([0]);
      expect(await redis.get(zaloSendClaimKey(f.accountId, m.externalMessageId, 1))).toBeNull();
      expect(await statusEvents(f, m.id)).toEqual([
        expect.objectContaining({ status: 'unknown', error: 'unknown' }),
      ]);
    },
    LONG,
  );

  it(
    'answered but the result was never recorded: settled from the stored reply, no new command',
    async () => {
      const f = await fixture();
      const gw = gateway(f, viaFake(f));
      const m = await send(f);
      await claimedNoDecision(f, m.id);
      await pushAttemptZero(f, m);
      const box = zaloSendReplyKey(f.accountId, m.externalMessageId, 0);
      await eventually(async () => expect(await redis.get(box)).not.toBeNull());
      await startSendWorker();
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({ status: 'sent', error: null, attempts: 1 }),
      );
      await pause(500);
      expect(gw.commands.map((c) => c.attempt)).toEqual([0]);
      expect(await statusEvents(f, m.id)).toEqual([
        expect.objectContaining({ status: 'sent', error: null }),
      ]);
    },
    LONG,
  );

  it(
    'claimed in the database but never pushed: that same attempt goes out once',
    async () => {
      const f = await fixture();
      const gw = gateway(f, viaFake(f));
      const m = await send(f);
      await claimedNoDecision(f, m.id);
      await startSendWorker();
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({ status: 'sent', error: null, attempts: 1 }),
      );
      expect(gw.commands.map((c) => c.attempt)).toEqual([0]);
    },
    LONG,
  );
});

describe('send processor: the retry window (owner decision on #462)', () => {
  it.each([
    ['never attempted: the limiter wait does not expire it', 0, null, 'sent', 1],
    ['attempted: expired, failed with its last code', 1, 'temporary', 'failed', 0],
  ] as const)(
    '%s',
    async (_name, attempts, error, status, commands) => {
      const f = await fixture();
      const gw = gateway(f, viaFake(f));
      const m = await send(f);
      await withTenant(f.tenantId, (tx) =>
        tx.execute(sql`UPDATE messages SET send_attempts = ${attempts}, send_error = ${error},
            send_sdk_code = ${attempts > 0 ? 216 : null}::int
          WHERE id = ${m.id}`),
      );
      const envelope = await envelopeOf(f, m.id);
      await drain(); // the relay must not add it: this job is 31 minutes old
      await f.queue.add('message.send', envelope.payload, {
        jobId: relayJobId({ tenantId: f.tenantId, id: envelope.id }),
        priority: 1,
        attempts: 1,
        timestamp: Date.now() - 31 * 60_000,
      });
      await redis.sadd(SEND_QUEUES_KEY, sendQueueName(f.accountId)); // found at start (discovery)
      await startSendWorker();
      await eventually(async () => expect((await row(f, m.id)).status).toBe(status));
      if (status === 'failed') expect((await row(f, m.id)).error).toBe('temporary');
      expect(await sdkCodeOf(f, m.id)).toBe(status === 'failed' ? 216 : null);
      expect(gw.commands).toHaveLength(commands);
    },
    LONG,
  );
});

/** Adds a message's send job straight to BullMQ as if added `ageMs` ago (the relay must not). */
async function addAged(f: Fixture, messageId: string, ageMs: number) {
  const envelope = await envelopeOf(f, messageId);
  await drain();
  await f.queue.add('message.send', envelope.payload, {
    jobId: relayJobId({ tenantId: f.tenantId, id: envelope.id }),
    priority: 1,
    attempts: 1,
    timestamp: Date.now() - ageMs,
  });
  await redis.sadd(SEND_QUEUES_KEY, sendQueueName(f.accountId)); // found at start (discovery)
  return envelope;
}
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('send processor: settling an attempt the gateway never took (review round 2)', () => {
  it.each([
    ['removed account: failed channel_removed', true, MINUTE, 'failed', 'channel_removed'],
    ['past the retry window: unknown, no late push', false, 31 * MINUTE, 'unknown', 'unknown'],
    ['removed, claim too old to trust: unknown', true, 13 * HOUR, 'unknown', 'unknown'],
  ] as const)(
    '%s',
    async (_name, removed, ageMs, status, error) => {
      const f = await fixture();
      const gw = gateway(f, viaFake(f));
      const m = await send(f);
      await claimedNoDecision(f, m.id); // attempt 0 claimed in the database, never pushed
      if (removed) await removeAccount(f);
      await addAged(f, m.id, ageMs);
      await startSendWorker();
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({ status, error, attempts: 1 }),
      );
      await pause(1_000);
      expect(gw.commands).toHaveLength(0);
      // Fenced: the gateway can never take that attempt now.
      const claim = zaloSendClaimKey(f.accountId, m.externalMessageId, 0);
      expect(await redis.get(claim)).toBe(ZALO_SEND_CLAIM_CORE);
      expect(await statusEvents(f, m.id)).toEqual([expect.objectContaining({ status, error })]);
    },
    LONG,
  );

  it(
    'an attempt still unsettled after a day is unknown, even while Redis cannot answer',
    async () => {
      const f = await fixture();
      const gw = gateway(f, viaFake(f));
      const m = await send(f);
      await claimedNoDecision(f, m.id);
      // GET of the claim fails (WRONGTYPE): before the bound, settling waits again and again.
      await redis.rpush(zaloSendClaimKey(f.accountId, m.externalMessageId, 0), 'x');
      await addAged(f, m.id, 25 * HOUR);
      await startSendWorker();
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({ status: 'unknown', error: 'unknown' }),
      );
      expect(gw.commands).toHaveLength(0);
    },
    LONG,
  );
});

describe('send processor: a pre-push error never ends the job silently (review round 2)', () => {
  it.each([
    ['under a day: delayed, still queued', MINUTE, 'queued', null],
    ['past a day: failed temporary (staff can retry)', 25 * HOUR, 'failed', 'temporary'],
  ] as const)(
    '%s',
    async (_name, ageMs, status, error) => {
      const f = await fixture();
      const gw = gateway(f, viaFake(f));
      const m = await send(f);
      // The limiter script fails (WRONGTYPE: its gap key is a set): an error before any push.
      await redis.zadd(`spamkt:send-rate:${f.accountId}:next`, 1, 'x');
      const envelope = await addAged(f, m.id, ageMs);
      await startSendWorker();
      const job = await jobOf(f, m.id);
      expect(job.id).toBe(relayJobId({ tenantId: f.tenantId, id: envelope.id }));
      if (status === 'queued') {
        await eventually(async () => expect(await job.getState()).toBe('delayed'));
      } else {
        await eventually(async () => expect((await row(f, m.id)).status).toBe('failed'));
        expect(await statusEvents(f, m.id)).toEqual([
          expect.objectContaining({ status: 'failed', error: 'temporary' }),
        ]);
      }
      expect(await row(f, m.id)).toMatchObject({ status, error, attempts: 0 });
      expect(gw.commands).toHaveLength(0);
    },
    LONG,
  );
});

describe('send processor: limits and priority (invariant 6)', () => {
  it(
    'A16: 20 old sends in the hour no longer block: the default has no hourly cap',
    async () => {
      const f = await fixture();
      const now = await redisNow();
      const seeded = Array.from({ length: 20 }, (_, i) => [
        now - 30 * 60_000 + i * 1000,
        `seed-${i}`,
      ]);
      await redis.zadd(`spamkt:send-rate:${f.accountId}:all`, ...seeded.flat());
      const gw = gateway(f, viaFake(f));
      await startSendWorker();
      const m = await send(f);
      await eventually(async () => expect((await row(f, m.id)).status).toBe('sent'));
      expect(gw.commands.map((cmd) => cmd.command.externalMessageId)).toEqual([
        m.externalMessageId,
      ]);
      expect(await redis.zcard(`spamkt:send-rate:${f.accountId}:all`)).toBe(20); // not written
    },
    LONG,
  );

  it(
    'an hourly cap re-imposed by an override makes the job wait: nothing reaches the gateway',
    async () => {
      const f = await fixture();
      const now = await redisNow();
      const seeded = Array.from({ length: 20 }, (_, i) => [
        now - 30 * 60_000 + i * 1000,
        `seed-${i}`,
      ]);
      await redis.zadd(`spamkt:send-rate:${f.accountId}:all`, ...seeded.flat());
      const gw = gateway(f, viaFake(f));
      await startSendWorker({ sendsPerHour: 20 });
      const m = await send(f);
      const job = await jobOf(f, m.id);
      await pause(2_000);
      expect(gw.commands).toHaveLength(0);
      expect(await row(f, m.id)).toMatchObject({ status: 'queued', error: null, attempts: 0 });
      expect(['wait', 'prioritized', 'waiting']).toContain(await job.getState());
      expect((await f.queue.getJob(job.id!))?.attemptsMade).toBe(0); // not failed, no attempt spent
    },
    LONG,
  );

  it(
    'A16: no bulk share: with 14 old bulk sends a campaign and a manual send both go out',
    async () => {
      const f = await fixture();
      const now = await redisNow();
      for (const set of ['all', 'bulk']) {
        const seeded = Array.from({ length: 14 }, (_, i) => [
          now - 30 * 60_000 + i * 1000,
          `seed-${set}-${i}`,
        ]);
        await redis.zadd(`spamkt:send-rate:${f.accountId}:${set}`, ...seeded.flat());
      }
      const gw = gateway(f, viaFake(f));
      await startSendWorker();
      const c = await campaign(f);
      await eventually(async () => expect((await row(f, c.id)).status).toBe('sent'));
      const m = await send(f);
      await eventually(async () => expect((await row(f, m.id)).status).toBe('sent'));
      expect(gw.commands.map((cmd) => cmd.command.externalMessageId)).toEqual([
        c.externalMessageId,
        m.externalMessageId,
      ]);
    },
    LONG,
  );

  it(
    'a manual send added after a campaign send runs first once the limiter opens',
    async () => {
      const f = await fixture();
      await redis.set(
        `spamkt:send-rate:${f.accountId}:next`,
        (await redisNow()) + 1_500,
        'PX',
        60_000,
      );
      const gw = gateway(f, viaFake(f));
      await startSendWorker();
      const c = await campaign(f);
      await jobOf(f, c.id);
      await pause(300); // taken first and sent back by the limiter (RateLimitError)
      const m = await send(f);
      await eventually(() => expect(gw.commands.length).toBeGreaterThanOrEqual(1));
      expect(gw.commands[0]!.command.externalMessageId).toBe(m.externalMessageId);
      await vi.waitFor(() => expect(gw.commands).toHaveLength(2), { timeout: 20_000 });
      expect(gw.commands[1]!.command).toMatchObject({
        externalMessageId: c.externalMessageId,
        origin: 'campaign',
        priority: 'campaign',
      });
    },
    LONG,
  );

  it(
    'two manual sends keep their order (A before B)',
    async () => {
      const f = await fixture();
      await redis.set(
        `spamkt:send-rate:${f.accountId}:next`,
        (await redisNow()) + 1_500,
        'PX',
        60_000,
      );
      const gw = gateway(f, viaFake(f));
      await startSendWorker();
      const a = await send(f);
      await jobOf(f, a.id);
      await pause(300);
      const b = await send(f);
      await vi.waitFor(() => expect(gw.commands).toHaveLength(2), { timeout: 25_000 });
      expect(gw.commands.map((c) => c.command.externalMessageId)).toEqual([
        a.externalMessageId,
        b.externalMessageId,
      ]);
    },
    LONG,
  );
});

describe('send processor: removed accounts', () => {
  it(
    'removed before the job runs: failed channel_removed, nothing sent',
    async () => {
      const f = await fixture();
      const gw = gateway(f, viaFake(f));
      const m = await send(f);
      await removeAccount(f);
      await startSendWorker(); // the relay still routes it: the account is the tenant's (any lifecycle)
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({
          status: 'failed',
          error: 'channel_removed',
          attempts: 0,
        }),
      );
      expect(gw.commands).toHaveLength(0);
      expect(await statusEvents(f, m.id)).toEqual([
        expect.objectContaining({ status: 'failed', error: 'channel_removed' }),
      ]);
    },
    LONG,
  );

  it(
    'removed while the job waits on the limiter: failed channel_removed, nothing sent',
    async () => {
      const f = await fixture();
      await redis.set(
        `spamkt:send-rate:${f.accountId}:next`,
        (await redisNow()) + 2_000,
        'PX',
        60_000,
      );
      const gw = gateway(f, viaFake(f));
      await startSendWorker();
      const m = await send(f);
      await jobOf(f, m.id);
      await pause(500);
      await removeAccount(f);
      await eventually(async () =>
        expect(await row(f, m.id)).toMatchObject({ status: 'failed', error: 'channel_removed' }),
      );
      expect(gw.commands).toHaveLength(0);
      expect(await statusEvents(f, m.id)).toHaveLength(1);
    },
    LONG,
  );
});

describe('send processor: relay ownership and discovery (#102)', () => {
  it(
    "a tenant's send job naming another tenant's account is dead-lettered, never queued",
    async () => {
      const mine = await bareAccount();
      const theirs = await bareAccount();
      const id = uuidv7();
      const data = { messageId: uuidv7(), priority: 'manual' };
      const job = {
        tenantId: mine.tenantId,
        type: 'message.send',
        version: 1,
        channelAccountId: theirs.accountId,
        data,
      };
      await withTenant(mine.tenantId, (tx) =>
        tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
        VALUES (${id}::uuid, ${mine.tenantId}::uuid, 'queue.job', 1,
          ${JSON.stringify({ ...job, jobId: id })}::jsonb)`),
      );
      deadIds.push(id);
      await startSendWorker();
      await eventually(async () => {
        const entries = await redis.xrange(OUTBOX_DEAD_LETTER, '-', '+');
        const entry = entries.find(([, fields]) => fields.includes(id));
        expect(entry?.[1]).toContain('RELAY_ACCOUNT_FOREIGN');
      });
      expect(await theirs.queue.getJobCounts('waiting', 'prioritized', 'delayed')).toEqual({
        waiting: 0,
        prioritized: 0,
        delayed: 0,
      });
      expect(await redis.sismember(SEND_QUEUES_KEY, sendQueueName(theirs.accountId))).toBe(0);
    },
    LONG,
  );

  it(
    'the relay starts the send Worker and records its queue; a fresh worker finds it there',
    async () => {
      const f = await fixture();
      gateway(f, viaFake(f));
      await startSendWorker();
      const first = await send(f);
      await eventually(async () => expect((await row(f, first.id)).status).toBe('sent'));
      expect(await f.queue.getWorkersCount()).toBeGreaterThanOrEqual(1);
      expect(await redis.sismember(SEND_QUEUES_KEY, sendQueueName(f.accountId))).toBe(1);
      await stopWorker();
      await eventually(async () => expect(await f.queue.getWorkersCount()).toBe(0));
      // A job already in BullMQ, its outbox row published: only SEND_QUEUES_KEY can lead to it.
      const second = await send(f);
      const envelope = await withTenant(f.tenantId, async (tx) => {
        const { rows } = await tx.execute<{
          id: string;
          payload: Record<string, unknown>;
        }>(sql`SELECT
          id, payload FROM outbox_events WHERE event_type = 'queue.job'
          AND payload->'data'->>'messageId' = ${second.id}`);
        return rows[0]!;
      });
      await drain();
      await skipGap(f);
      await f.queue.add('message.send', envelope.payload, {
        jobId: relayJobId({ tenantId: f.tenantId, id: envelope.id }),
        priority: 1,
        attempts: 1,
      });
      await startSendWorker();
      await eventually(async () => expect((await row(f, second.id)).status).toBe('sent'));
    },
    LONG,
  );

  it('writes no audit row containing a message text', async () => {
    for (const tenantId of tenants) {
      const found = await withTenant(tenantId, async (tx) => {
        const { rows } = await tx.execute<{ stored: string }>(sql`SELECT concat_ws(' ', a.action,
            a.before::text, a.after::text) AS "stored" FROM audit_logs a`);
        return rows.map((r) => r.stored).join('\n');
      });
      for (const secret of secrets) expect(found).not.toContain(secret);
    }
    for (const secret of secrets) expect(raw).not.toContain(secret);
  });
});
