import { Writable } from 'node:stream';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  inboundMessageSchema,
  type InboundMessage,
  ZALO_CORE_GROUP,
  zaloEventsStreamKey,
} from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { branches, users } from '../../../src/db/schema/index.js';
import { withTenant, closeDatabase } from '../../../src/platform/db/index.js';
import { createChannelAccount } from '../../../src/modules/channel/channel-account.repository.js';
import {
  createIngestProcessor,
  type IngestHandlers,
} from '../../../src/modules/channel/inbound/ingest.js';
import {
  CoreStreamConsumer,
  createIngestLogger,
} from '../../../src/modules/channel/inbound/core-consumer.js';
import { createMessageHandler } from '../../../src/modules/chat/inbound/message-ingest.js';
import { recallHandler } from '../../../src/modules/chat/inbound/recall.js';
import { createTestTenant } from '../../support/tenant-fixture.js';
import { createTestStreams } from '../../support/zalo-stream.js';

const connection = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
};
const redis = new Redis(connection);
redis.on('error', () => {
  /* Awaited commands report failures. */
});
const streamsList: ReturnType<typeof createTestStreams>[] = [];
const consumers: CoreStreamConsumer[] = [];
const logs: string[] = [];
const secrets: string[] = [];
const logger = createIngestLogger(
  'debug',
  new Writable({
    write(chunk: Buffer, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  }),
);
async function fixture(tenantId = '', echo: 'before_result' | 'after_result' = 'after_result') {
  tenantId ||= await createTestTenant(`Messages ${uuidv7()}`);
  const branchId = uuidv7();
  const createdBy = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
    await tx.insert(users).values({
      id: createdBy,
      tenantId,
      fullName: `Owner ${createdBy}`,
      email: `${createdBy}@example.vn`,
    });
  });
  const kind = 'zalo_personal' as const;
  const result = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, createdBy, kind }, 1),
  );
  if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  const scope = { tenantId, channelAccountId: result.id, kind };
  const streams = createTestStreams(redis);
  streamsList.push(streams);
  await streams.register(result.id);
  const at = new Date().toISOString();
  const fake = new FakeChannel({ echo, now: () => new Date(at) });
  await fake.start(scope);
  let replay = false;
  fake.onEvent(async (event) => {
    if (event.type !== 'message' && event.type !== 'recall') return;
    const raw = await streams.appendRaw(scope, {
      listener: replay ? 'old_messages' : 'message',
      payload: replay
        ? { messages: [{ msgId: event.externalEventId }] }
        : { data: { msgId: event.externalEventId } },
    });
    await streams.appendEvent(scope, event, raw);
  });
  return {
    ...scope,
    createdBy,
    branchId,
    at,
    streams,
    fake,
    setReplay: () => {
      replay = true;
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function event(f: Fixture, overrides: Partial<InboundMessage> = {}): InboundMessage {
  const uid = `uid-${uuidv7()}`;
  const name = `name-${uuidv7()}`;
  const text = `text-${uuidv7()}`;
  secrets.push(uid, name, text);
  return inboundMessageSchema.parse({
    type: 'message',
    tenantId: f.tenantId,
    channelAccountId: f.channelAccountId,
    externalEventId: uuidv7(),
    cliMsgId: null,
    threadType: 'user',
    threadId: uid,
    senderUid: uid,
    senderName: name,
    direction: 'inbound',
    origin: 'customer',
    msgType: 'webchat',
    text,
    ts: new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    quoteMsgId: null,
    attachment: null,
    externalMessageId: null,
    ...overrides,
  });
}
function consume(f: Fixture, handler: IngestHandlers['message'] = createMessageHandler(logger)) {
  const processor = createIngestProcessor({ message: handler, recall: recallHandler });
  const outcomes: string[] = [];
  const c = new CoreStreamConsumer({
    connect: () => new Redis(connection),
    logger,
    process: async (record) => {
      const result = await processor(record);
      outcomes.push(result.kind);
      return result;
    },
    options: {
      indexKey: f.streams.indexKey,
      deadLetterKey: f.streams.deadLetterKey,
      consumer: `core:${uuidv7()}`,
      blockMs: 20,
      claimIdleMs: 30,
      discoverMs: 40,
      maxAttempts: 20,
    },
  });
  consumers.push(c);
  c.start();
  return outcomes;
}
async function drained(f: Fixture, outcomes: string[], count: number) {
  await vi.waitFor(async () => {
    expect(outcomes.filter((x) => x === 'ack').length).toBeGreaterThanOrEqual(count);
    expect(
      (
        (await redis.xpending(zaloEventsStreamKey(f.channelAccountId), ZALO_CORE_GROUP)) as [number]
      )[0],
    ).toBe(0);
    expect(await redis.xlen(f.streams.deadLetterKey)).toBe(0);
  });
}
async function snapshot(f: Fixture, tenantId = f.tenantId) {
  return withTenant(tenantId, async (tx) => ({
    messages: (
      await tx.execute<{
        id: string;
        origin: string;
        send_status: string;
        merged_into_id: string | null;
        zalo_msg_id: string;
        text: string;
        sender_uid: string;
        sender_name: string;
        sent_at: string;
        provider_ts: string;
        recalled_at: string | null;
      }>(sql`
      SELECT id, origin, send_status, merged_into_id, zalo_msg_id, text, sender_uid, sender_name, sent_at, provider_ts, recalled_at FROM messages WHERE channel_account_id = ${f.channelAccountId}`)
    ).rows,
    customers:
      // S15-06 (ADR 0003 M19): ingested customers have no primary branch; found by identity.
      (
        await tx.execute<{
          id: string;
          display_name: string | null;
          primary_branch_id: string | null;
        }>(sql`
      SELECT DISTINCT c.id, c.display_name, c.primary_branch_id FROM customers c
      JOIN customer_identities i ON i.customer_id = c.id
      WHERE i.channel_account_id = ${f.channelAccountId} AND i.kind = 'zalo_uid'`)
      ).rows,
    identities: (
      await tx.execute<{ customer_id: string }>(
        sql`SELECT customer_id FROM customer_identities WHERE channel_account_id = ${f.channelAccountId}`,
      )
    ).rows,
    conversations: (
      await tx.execute<{
        id: string;
        customer_id: string | null;
        thread_type: string;
        title: string | null;
        status: string;
        status_at: string;
        last_message_at: string;
        last_message_direction: string | null;
        last_inbound_at: string | null;
        last_message_id: string;
        last_message_preview: string | null;
      }>(sql`
      SELECT id, customer_id, thread_type, title, status, status_at, last_message_at, last_message_direction, last_inbound_at, last_message_id, last_message_preview FROM conversations WHERE channel_account_id = ${f.channelAccountId}`)
    ).rows,
  }));
}
afterEach(async () => {
  for (const c of consumers.splice(0)) await c.stop();
  for (const secret of secrets) expect(logs.join('')).not.toContain(secret);
});
afterAll(async () => {
  try {
    for (const streams of streamsList) await streams.cleanup();
  } finally {
    try {
      await redis.quit();
    } finally {
      await closeDatabase();
    }
  }
});

describe('recall ingest', () => {
  it.each([true, false])(
    'applies recall before original: %s and keeps first recall on replay',
    async (before) => {
      const f = await fixture();
      const m = event(f);
      const recall = {
        type: 'recall' as const,
        tenantId: f.tenantId,
        channelAccountId: f.channelAccountId,
        externalEventId: uuidv7(),
        recalledMsgId: m.externalEventId,
        threadType: m.threadType,
        threadId: m.threadId,
        senderUid: m.senderUid,
        ts: m.ts,
        receivedAt: m.receivedAt,
      };
      const outcomes = consume(f);
      if (before) await f.fake.inject(recall);
      await f.fake.inject(m);
      if (!before) await f.fake.inject(recall);
      await drained(f, outcomes, 4);
      const first = await snapshot(f);
      expect(Date.parse(first.messages[0]!.recalled_at!)).toBe(Date.parse(m.ts!));
      expect(first.conversations[0]?.last_message_preview).toBeNull();
      await f.fake.inject({ ...recall, ts: new Date(Date.parse(m.ts!) + 1000).toISOString() });
      await f.fake.inject(m);
      await drained(f, outcomes, 8);
      expect(await snapshot(f)).toEqual(first);
    },
  );
});
