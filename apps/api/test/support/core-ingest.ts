import { Writable } from 'node:stream';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { expect, vi } from 'vitest';
import {
  inboundMessageSchema,
  type InboundMessage,
  ZALO_CORE_GROUP,
  zaloEventsStreamKey,
} from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { branches, users } from '../../src/db/schema/index.js';
import { withTenant } from '../../src/platform/db/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  CoreStreamConsumer,
  createIngestLogger,
} from '../../src/modules/channel/inbound/core-consumer.js';
import {
  createIngestProcessor,
  type IngestHandlers,
} from '../../src/modules/channel/inbound/ingest.js';
import {
  createStatusHandler,
  createStatusLogger,
} from '../../src/modules/channel/inbound/status-ingest.js';
import { messageHandler } from '../../src/modules/chat/inbound/message-ingest.js';
import { createTestTenant } from './tenant-fixture.js';
import { createTestStreams } from './zalo-stream.js';

export const connection = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
};
export function harness() {
  const redis = new Redis(connection);
  redis.on('error', () => {
    /* Awaited commands report failures. */
  });
  const fixtures: IngestFixture[] = [];
  const consumers: CoreStreamConsumer[] = [];
  const logs: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  });
  async function fixture(now?: () => Date) {
    const tenantId = await createTestTenant(`Ingest ${uuidv7()}`);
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
    const account = await withTenant(tenantId, (tx) =>
      createChannelAccount(tx, { tenantId, branchId, createdBy, kind }, 1),
    );
    if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    await withTenant(tenantId, (tx) =>
      tx.execute(
        sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${account.id}`,
      ),
    );
    const scope = { tenantId, channelAccountId: account.id, kind };
    const streams = createTestStreams(redis);
    await streams.register(account.id);
    const fake = new FakeChannel(now === undefined ? {} : { now });
    await fake.start(scope);
    fake.onEvent(async (event) => {
      await streams.appendEvent(scope, event, null);
    });
    const f = { ...scope, streams, fake };
    fixtures.push(f);
    return f;
  }
  function consume(f: IngestFixture, handlers: IngestHandlers = {}) {
    const outcomes: string[] = [];
    const process = createIngestProcessor({
      message: messageHandler,
      status: createStatusHandler(createStatusLogger('debug', destination)),
      ...handlers,
    });
    const consumer = new CoreStreamConsumer({
      connect: () => new Redis(connection),
      logger: createIngestLogger('debug', destination),
      process: async (record) => {
        const result = await process(record);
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
    consumers.push(consumer);
    consumer.start();
    return outcomes;
  }
  async function drained(f: IngestFixture, outcomes: string[], count: number) {
    await vi.waitFor(async () => {
      expect(outcomes.filter((o) => o === 'ack')).toHaveLength(count);
      expect(
        (
          (await redis.xpending(zaloEventsStreamKey(f.channelAccountId), ZALO_CORE_GROUP)) as [
            number,
          ]
        )[0],
      ).toBe(0);
    });
  }
  return {
    redis,
    logs,
    destination,
    fixture,
    consume,
    drained,
    async stop() {
      for (const c of consumers.splice(0)) await c.stop();
    },
    async cleanup() {
      for (const f of fixtures) await f.streams.cleanup();
      await redis.quit();
    },
  };
}
export type IngestFixture = {
  tenantId: string;
  channelAccountId: string;
  kind: 'zalo_personal';
  streams: ReturnType<typeof createTestStreams>;
  fake: FakeChannel;
};
export function message(f: IngestFixture, overrides: Partial<InboundMessage> = {}): InboundMessage {
  return inboundMessageSchema.parse({
    ...f,
    type: 'message',
    externalEventId: uuidv7(),
    threadType: 'user',
    threadId: `uid-${uuidv7()}`,
    senderUid: `sender-${uuidv7()}`,
    senderName: `name-${uuidv7()}`,
    origin: 'customer',
    text: `text-${uuidv7()}`,
    msgType: 'webchat',
    receivedAt: new Date().toISOString(),
    ...overrides,
  });
}
export async function events(f: IngestFixture) {
  return withTenant(
    f.tenantId,
    async (tx) =>
      (
        await tx.execute<{
          event_type: string;
          payload: Record<string, unknown>;
        }>(sql`SELECT event_type, payload FROM outbox_events WHERE
    (event_type = 'channel_account.status_changed' AND payload->>'channelAccountId' = ${f.channelAccountId}) OR
    (event_type IN ('message.received', 'conversation.updated') AND payload->>'conversationId' IN
      (SELECT id::text FROM conversations WHERE channel_account_id = ${f.channelAccountId})) OR
    (event_type = 'queue.job' AND payload->'data'->>'messageId' IN
      (SELECT id::text FROM messages WHERE channel_account_id = ${f.channelAccountId}))`)
      ).rows,
  );
}
