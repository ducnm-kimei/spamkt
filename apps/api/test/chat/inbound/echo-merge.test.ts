import { Writable } from 'node:stream';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  clientOnlyEventId,
  inboundMessageSchema,
  inboundRecallSchema,
  type InboundMessage,
  type SendCommand,
  type SendResult,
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
import { applySentResult } from '../../../src/modules/chat/inbound/echo-merge.js';
import { queueCampaignMessage } from '../../../src/modules/chat/send/outbound.repository.js';
import { recallHandler } from '../../../src/modules/chat/inbound/recall.js';
import { applySlaMessage } from '../../../src/modules/chat/sla/sla.repository.js';
import type { LockedAccount } from '../../../src/modules/channel/inbound/ingest.js';
import type { Tx } from '../../../src/platform/db/index.js';
import { onGatewayConnection } from '../../support/db.js';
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
  await vi.waitFor(
    async () => {
      expect(outcomes.filter((x) => x === 'ack').length).toBeGreaterThanOrEqual(count);
      expect(
        (
          (await redis.xpending(zaloEventsStreamKey(f.channelAccountId), ZALO_CORE_GROUP)) as [
            number,
          ]
        )[0],
      ).toBe(0);
      expect(await redis.xlen(f.streams.deadLetterKey)).toBe(0);
      // Default waitFor budget is 1 s; under the full parallel suite six acks take longer (S3-09a local CI).
    },
    { timeout: 4000, interval: 25 },
  );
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
        }>(sql`
      SELECT DISTINCT c.id, c.display_name FROM customers c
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

async function queued(f: Fixture) {
  const seed = event(f, { ts: new Date(Date.parse(f.at) - 1000).toISOString() });
  await f.fake.inject(seed);
  const outcomes = consume(f);
  await drained(f, outcomes, 2);
  const conversationId = (await snapshot(f)).conversations[0]!.id;
  const id = uuidv7();
  const externalMessageId = uuidv7();
  await withTenant(f.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
      direction, origin, msg_type, content_kind, text, external_message_id, send_status, sent_by_user_id, received_at)
      VALUES (${id}, current_setting('app.tenant_id')::uuid, ${f.at}, ${conversationId}, ${f.channelAccountId},
      'outbound', 'staff', 'webchat', 'text', ${seed.text}, ${externalMessageId}, 'queued', ${f.createdBy}, ${f.at})`);
    await tx.execute(sql`INSERT INTO message_keys (id, tenant_id, channel_account_id, kind, key, message_id, message_sent_at)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${f.channelAccountId}, 'external_message_id', ${externalMessageId}, ${id}, ${f.at})`);
  });
  const command: SendCommand = {
    tenantId: f.tenantId,
    channelAccountId: f.channelAccountId,
    externalMessageId,
    origin: 'staff',
    priority: 'manual',
    threadType: 'user',
    threadId: seed.threadId,
    content: { type: 'text', text: seed.text! },
    quoteMsgId: null,
  };
  return { id, command, outcomes };
}
async function lockAccount(tx: Tx, id: string): Promise<LockedAccount> {
  const result =
    await tx.execute<LockedAccount>(sql`SELECT id, tenant_id AS "tenantId", branch_id AS "branchId",
    kind, lifecycle, session_state AS "sessionState", status_changed_at AS "statusChangedAt", self_uid AS "selfUid"
    FROM channel_accounts WHERE id = ${id} FOR NO KEY UPDATE`);
  return result.rows[0]!;
}
async function apply(f: Fixture, result: SendResult) {
  if (result.status !== 'sent') throw new Error('EXPECTED_SENT');
  await withTenant(f.tenantId, async (tx) => {
    const account = await lockAccount(tx, f.channelAccountId);
    await applySentResult(tx, account, result, logger);
  });
}

describe('echo merge', () => {
  it.each(['before_result', 'after_result'] as const)(
    'merges %s echoes, including cli-only results and replay',
    async (order) => {
      for (const omit of [false, true]) {
        const f = await fixture('', order);
        const q = await queued(f);
        if (omit) f.fake.omitNextMsgId();
        const result = await f.fake.send(q.command);
        if (order === 'before_result') await drained(f, q.outcomes, 4);
        await apply(f, result);
        await f.fake.flushEchoes();
        await drained(f, q.outcomes, 4);
        await apply(f, result);
        if (result.status !== 'sent') throw new Error('EXPECTED_SENT');
        await f.fake.emitCorrelatedEcho(q.command, result.cliMsgId!);
        await drained(f, q.outcomes, 6);
        const data = await snapshot(f);
        expect(
          data.messages.filter((m) => m.merged_into_id === null && m.origin !== 'customer'),
        ).toHaveLength(1);
        expect(data.messages.find((m) => m.id === q.id)).toMatchObject({
          origin: 'staff',
          send_status: 'sent',
          zalo_msg_id: 'fake-msg-1',
        });
        if (order === 'before_result')
          expect(data.messages.find((m) => m.origin === 'other_device')?.merged_into_id).toBe(q.id);
        expect(data.conversations[0]).toMatchObject({ last_message_id: q.id, status: 'waiting' });
        const keys = await withTenant(f.tenantId, (tx) =>
          tx.execute<{ message_id: string }>(sql`SELECT message_id FROM message_keys
        WHERE channel_account_id = ${f.channelAccountId} AND kind = 'zalo_msg_id' AND key = 'fake-msg-1'`),
        );
        expect(keys.rows[0]?.message_id).toBe(q.id);
      }
    },
  );
  it.each(['other_device', 'staff'] as const)(
    'accepts %s echo ids when provider timestamps differ',
    async (origin) => {
      const f = await fixture();
      const q = await queued(f);
      f.fake.omitNextMsgId();
      const result = await f.fake.send(q.command);
      if (result.status !== 'sent' || result.sentAt === null) throw new Error('EXPECTED_SENT');
      await apply(f, result);
      const start = logs.length;
      const echo = event(f, {
        ...(origin === 'staff'
          ? { origin: 'staff' as const, externalMessageId: q.command.externalMessageId }
          : { origin: 'other_device' as const, externalMessageId: null }),
        direction: 'outbound',
        threadId: q.command.threadId,
        cliMsgId: result.cliMsgId,
        ts: new Date(Date.parse(f.at) + 1000).toISOString(),
      });
      await f.fake.inject(echo);
      await f.fake.inject(echo);
      await drained(f, q.outcomes, 6);
      const row = (await snapshot(f)).messages.find((m) => m.id === q.id)!;
      expect(row.zalo_msg_id).toBe(echo.externalEventId);
      expect(Date.parse(row.provider_ts)).toBe(Date.parse(result.sentAt));
      expect(logs.slice(start).join('')).not.toContain('PROVIDER_ID_CONFLICT');
    },
  );
  // S3-16b (US-INB-15; brainstorm §3.2; invariant 4): the echo of a staff reply is no second reply.
  it.each(['before_result', 'after_result'] as const)(
    'the %s echo of a staff reply records no second response event',
    async (order) => {
      const f = await fixture('', order);
      const q = await queued(f);
      // What queueOutboundMessage does after its insert (queued() writes the row directly).
      await withTenant(f.tenantId, async (tx) => {
        const { rows } = await tx.execute<{ id: string }>(sql`SELECT conversation_id::text AS "id"
          FROM messages WHERE id = ${q.id}`);
        const conversationId = rows[0]!.id;
        await tx.execute(sql`SELECT 1 FROM conversations WHERE id = ${conversationId} FOR UPDATE`);
        await applySlaMessage(tx, {
          conversationId,
          messageId: q.id,
          sentAt: f.at,
          origin: 'staff',
          delivery: 'live',
          responderUserId: f.createdBy,
        });
      });
      const result = await f.fake.send(q.command);
      if (order === 'before_result') await drained(f, q.outcomes, 4);
      await apply(f, result);
      await f.fake.flushEchoes();
      await drained(f, q.outcomes, 4);
      const state = await withTenant(f.tenantId, async (tx) => ({
        responses: (
          await tx.execute(sql`SELECT origin, responder_user_id::text AS "responder"
            FROM conversation_response_events WHERE conversation_id IN
              (SELECT id FROM conversations WHERE channel_account_id = ${f.channelAccountId})`)
        ).rows,
        marks: (
          await tx.execute(sql`SELECT awaiting_reply_since AS "awaiting" FROM conversations
            WHERE channel_account_id = ${f.channelAccountId}`)
        ).rows,
      }));
      expect(state).toEqual({
        responses: [{ origin: 'staff', responder: f.createdBy }],
        marks: [{ awaiting: null }],
      });
    },
  );
  it('keeps provider_ts null when a matched echo has no provider timestamp', async () => {
    const f = await fixture();
    const q = await queued(f);
    const echo = event(f, {
      origin: 'staff',
      direction: 'outbound',
      threadId: q.command.threadId,
      externalMessageId: q.command.externalMessageId,
      ts: null,
    });
    await f.fake.inject(echo);
    await drained(f, q.outcomes, 4);
    expect((await snapshot(f)).messages.find((m) => m.id === q.id)?.provider_ts).toBeNull();
  });
  it('does not assign a provider id whose key belongs to another message', async () => {
    const f = await fixture();
    const q = await queued(f);
    f.fake.omitNextMsgId();
    const result = await f.fake.send(q.command);
    if (result.status !== 'sent') throw new Error('EXPECTED_SENT');
    await apply(f, result);
    const original = (await snapshot(f)).messages.find((m) => m.origin === 'customer')!;
    const echo = event(f, {
      origin: 'other_device',
      direction: 'outbound',
      threadId: q.command.threadId,
      externalEventId: original.zalo_msg_id,
      cliMsgId: result.cliMsgId,
    });
    await f.fake.inject(echo);
    await f.fake.inject(echo);
    await drained(f, q.outcomes, 6);
    const rows = (await snapshot(f)).messages;
    expect(rows).toHaveLength(2);
    expect(rows.find((m) => m.id === q.id)?.zalo_msg_id).toBeNull();
    const keys = await withTenant(f.tenantId, (tx) =>
      tx.execute<{ message_id: string }>(sql`
      SELECT message_id FROM message_keys WHERE channel_account_id = ${f.channelAccountId}
        AND kind = 'zalo_msg_id' AND key = ${original.zalo_msg_id}`),
    );
    expect(keys.rows[0]?.message_id).toBe(original.id);
  });
  it('stores a distinct provider message despite a reused cliMsgId', async () => {
    const f = await fixture();
    const q = await queued(f);
    const result = await f.fake.send(q.command);
    if (result.status !== 'sent') throw new Error('EXPECTED_SENT');
    await apply(f, result);
    const echo = event(f, {
      origin: 'other_device',
      direction: 'outbound',
      threadId: q.command.threadId,
      cliMsgId: result.cliMsgId,
    });
    await f.fake.inject(echo);
    await f.fake.inject(echo);
    await drained(f, q.outcomes, 6);
    const rows = (await snapshot(f)).messages;
    expect(rows).toHaveLength(3);
    expect(rows.find((m) => m.id === q.id)?.zalo_msg_id).toBe(result.externalEventId);
    expect(rows.find((m) => m.zalo_msg_id === echo.externalEventId)).toMatchObject({
      origin: 'other_device',
      merged_into_id: null,
    });
  });
  it('marks a queued row sent from a gateway-matched echo and replays it', async () => {
    const f = await fixture();
    const q = await queued(f);
    const result = await f.fake.send(q.command);
    if (result.status !== 'sent') throw new Error('EXPECTED_SENT');
    await f.fake.emitCorrelatedEcho(q.command, result.cliMsgId!);
    await f.fake.emitCorrelatedEcho(q.command, result.cliMsgId!);
    await drained(f, q.outcomes, 6);
    const data = await snapshot(f);
    expect(data.messages).toHaveLength(2);
    expect(data.messages.find((m) => m.id === q.id)).toMatchObject({
      origin: 'staff',
      send_status: 'sent',
      zalo_msg_id: result.externalEventId,
    });
    const other = await fixture();
    expect((await snapshot(f, other.tenantId)).messages).toHaveLength(0);
  });
  it('accepts matched echoes, preserves failed, and falls back for unmatched echoes', async () => {
    const f = await fixture();
    const q = await queued(f);
    const result = await f.fake.send(q.command);
    if (result.status !== 'sent') throw new Error('EXPECTED_SENT');
    await withTenant(f.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE messages SET send_status = 'failed' WHERE id = ${q.id} AND sent_at = ${f.at}`,
      ),
    );
    await f.fake.emitCorrelatedEcho(q.command, result.cliMsgId!);
    await f.fake.emitCorrelatedEcho(q.command, result.cliMsgId!);
    await drained(f, q.outcomes, 6);
    expect((await snapshot(f)).messages.find((m) => m.id === q.id)).toMatchObject({
      send_status: 'failed',
      zalo_msg_id: result.externalEventId,
    });
    const unknown = event(f, {
      origin: 'staff',
      direction: 'outbound',
      externalMessageId: uuidv7(),
    });
    await f.fake.inject(unknown);
    await f.fake.inject(unknown);
    await drained(f, q.outcomes, 10);
    expect(
      (await snapshot(f)).messages.filter((m) => m.zalo_msg_id === unknown.externalEventId),
    ).toMatchObject([{ origin: 'other_device' }]);
    expect(logs.join('')).toContain('ECHO_AFTER_FAILED');
    expect(logs.join('')).toContain('ECHO_UNMATCHED');
  });
});

// S15-15e fix: an excluded group drops only events that would create a message; echoes of our
// own sends into that group are still matched/claimed (invariant 4).
// US-CMP-26: a campaign photo is one message with its caption; its self echo (a photo card with a
// CDN link) merges in either order and never loses the text or adds a second message.
describe('captioned campaign photo echo', () => {
  it.each(['before_result', 'after_result'] as const)(
    'keeps one captioned photo when the echo arrives %s',
    async (order) => {
      const f = await fixture();
      const outcomes = consume(f);
      const seed = event(f);
      await f.fake.inject(seed);
      await drained(f, outcomes, 1);
      const conversationId = (await snapshot(f)).conversations[0]!.id as string;
      const externalMessageId = uuidv7();
      const caption = `caption-${uuidv7()}`;
      secrets.push(caption);
      const storageKey = `tenants/${f.tenantId}/campaign/${f.branchId}/${uuidv7()}`;
      const { id } = await withTenant(f.tenantId, (tx) =>
        queueCampaignMessage(tx, {
          tenantId: f.tenantId,
          conversationId,
          accountId: f.channelAccountId,
          externalMessageId,
          text: caption,
          image: { storageKey, mimeType: 'image/png', sizeBytes: 3, width: 1, height: 1 },
        }),
      );
      const zaloId = uuidv7();
      const echo = event(f, {
        origin: 'other_device',
        direction: 'outbound',
        externalMessageId: null,
        externalEventId: zaloId,
        threadId: seed.threadId,
        msgType: 'chat.photo',
        text: caption,
        attachment: {
          href: 'https://photo-stal.zdn.vn/p.jpg',
          thumb: null,
          description: null,
          params: null,
        },
      });
      const sent: SendResult = {
        status: 'sent',
        tenantId: f.tenantId,
        channelAccountId: f.channelAccountId,
        externalMessageId,
        externalEventId: zaloId,
        cliMsgId: null,
        sentAt: f.at,
      };
      if (order === 'after_result') await apply(f, sent);
      await f.fake.inject(echo);
      await drained(f, outcomes, 2);
      await apply(f, sent);
      const live = (await snapshot(f)).messages.filter(
        (m) => m.merged_into_id === null && m.origin !== 'customer',
      );
      expect(live).toEqual([
        expect.objectContaining({
          id,
          origin: 'campaign',
          send_status: 'sent',
          zalo_msg_id: zaloId,
          text: caption,
        }),
      ]);
      const attachments = await withTenant(f.tenantId, (tx) =>
        tx.execute<{ key: string | null }>(
          sql`SELECT storage_key AS key FROM attachments WHERE message_id = ${id}::uuid`,
        ),
      );
      expect(attachments.rows).toEqual([{ key: storageKey }]);
    },
  );
});

async function excludedGroup(f: Fixture, group: string) {
  const id = uuidv7();
  await onGatewayConnection(async (query) => {
    await query('BEGIN');
    try {
      await query("SELECT set_config('app.tenant_id', $1, true)", [f.tenantId]);
      await query(
        `INSERT INTO channel_contacts (tenant_id, id, channel_account_id, kind, external_id,
           display_name, global_id, is_friend, member_count, last_synced_at)
         VALUES ($1, $2, $3, 'group', $4, NULL, NULL, NULL, NULL, now())`,
        [f.tenantId, id, f.channelAccountId, group],
      );
      await query('COMMIT');
    } catch (error) {
      await query('ROLLBACK');
      throw error;
    }
  });
  await withTenant(f.tenantId, async (tx) => {
    await tx.execute(sql`UPDATE channel_contacts SET excluded_at = now(),
      excluded_by_user_id = ${f.createdBy}, updated_at = now() WHERE id = ${id}`);
  });
}
describe('excluded group echoes (S15-15e)', () => {
  it('still matches an own echo into an excluded group but drops a customer message there', async () => {
    const f = await fixture();
    const group = `grp-${uuidv7()}`;
    const seed = event(f, {
      threadType: 'group',
      threadId: group,
      ts: new Date(Date.parse(f.at) - 1000).toISOString(),
    });
    await f.fake.inject(seed);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    const conversationId = (await snapshot(f)).conversations[0]!.id;
    const id = uuidv7();
    const externalMessageId = uuidv7();
    await withTenant(f.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
        direction, origin, msg_type, content_kind, text, external_message_id, send_status, sent_by_user_id, received_at)
        VALUES (${id}, current_setting('app.tenant_id')::uuid, ${f.at}, ${conversationId}, ${f.channelAccountId},
        'outbound', 'staff', 'webchat', 'text', ${seed.text}, ${externalMessageId}, 'queued', ${f.createdBy}, ${f.at})`);
      await tx.execute(sql`INSERT INTO message_keys (id, tenant_id, channel_account_id, kind, key, message_id, message_sent_at)
        VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${f.channelAccountId}, 'external_message_id', ${externalMessageId}, ${id}, ${f.at})`);
    });
    await excludedGroup(f, group);
    const command: SendCommand = {
      tenantId: f.tenantId,
      channelAccountId: f.channelAccountId,
      externalMessageId,
      origin: 'staff',
      priority: 'manual',
      threadType: 'group',
      threadId: group,
      content: { type: 'text', text: seed.text! },
      quoteMsgId: null,
    };
    const result = await f.fake.send(command);
    if (result.status !== 'sent') throw new Error('EXPECTED_SENT');
    await f.fake.emitCorrelatedEcho(command, result.cliMsgId!);
    await drained(f, outcomes, 4);
    expect((await snapshot(f)).messages.find((m) => m.id === id)).toMatchObject({
      origin: 'staff',
      send_status: 'sent',
      zalo_msg_id: result.externalEventId,
    });
    const customer = event(f, { threadType: 'group', threadId: group });
    await f.fake.inject(customer);
    await drained(f, outcomes, 6);
    const data = await snapshot(f);
    expect(data.messages).toHaveLength(2);
    expect(data.messages.find((m) => m.zalo_msg_id === customer.externalEventId)).toBeUndefined();
    const raw = await withTenant(
      f.tenantId,
      async (tx) =>
        (
          await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM channel_events_raw
            WHERE channel_account_id = ${f.channelAccountId} AND external_event_id = ${customer.externalEventId}`)
        ).rows[0]!.n,
    );
    expect(raw).toBe(1);
  });
});

describe('own messages of a phone sync that have only a client id', () => {
  type Thread = Pick<InboundMessage, 'threadId' | 'threadType'>;
  const own = (f: Fixture, t: Thread, cli: string, overrides: object = {}) =>
    event(f, {
      ...t,
      direction: 'outbound',
      origin: 'other_device',
      cliMsgId: cli,
      externalEventId: clientOnlyEventId(t.threadId, cli),
      delivery: 'history',
      ...overrides,
    } as Partial<InboundMessage>);
  const visible = async (f: Fixture) =>
    (await snapshot(f)).messages.filter((m) => m.merged_into_id === null);

  it.each(['user', 'group'] as const)('stores one once in a %s chat', async (threadType) => {
    const f = await fixture();
    const t = { threadId: `t-${uuidv7()}`, threadType };
    await f.fake.inject(own(f, t, '1001'));
    // The same sync again, and a second message of the thread.
    await f.fake.inject(own(f, t, '1001'));
    await f.fake.inject(own(f, t, '1002'));
    await drained(f, consume(f), 6);
    const rows = await visible(f);
    expect(rows).toHaveLength(2);
    for (const row of rows)
      expect(row).toMatchObject({ origin: 'other_device', zalo_msg_id: null });
    const keys = await withTenant(f.tenantId, (tx) =>
      tx.execute(
        sql`SELECT kind FROM message_keys WHERE channel_account_id = ${f.channelAccountId}`,
      ),
    );
    expect(keys.rows).toEqual([{ kind: 'cli_msg_id' }, { kind: 'cli_msg_id' }]);
  });

  it('adds nothing when the message is already in the chat', async () => {
    const f = await fixture();
    const t = { threadId: `t-${uuidv7()}`, threadType: 'user' as const };
    await f.fake.inject(own(f, t, '1001', { externalEventId: '555' }));
    await f.fake.inject(own(f, t, '1001'));
    await drained(f, consume(f), 4);
    expect(await visible(f)).toMatchObject([{ zalo_msg_id: '555' }]);
  });

  it('takes the global id that arrives later instead of a second copy', async () => {
    const f = await fixture();
    const t = { threadId: `t-${uuidv7()}`, threadType: 'user' as const };
    await f.fake.inject(own(f, t, '1001'));
    await f.fake.inject(own(f, t, '1001', { externalEventId: '555' }));
    await f.fake.inject(own(f, t, '1001', { externalEventId: '555' }));
    await f.fake.inject(own(f, t, '1001'));
    await drained(f, consume(f), 8);
    expect(await visible(f)).toMatchObject([{ zalo_msg_id: '555', origin: 'other_device' }]);
  });

  it('keeps the same client id of two chats apart', async () => {
    const f = await fixture();
    for (const n of [1, 2])
      await f.fake.inject(own(f, { threadId: `t${n}-${uuidv7()}`, threadType: 'user' }, '1001'));
    await drained(f, consume(f), 4);
    expect(await visible(f)).toHaveLength(2);
  });

  it('never writes the local id as a Zalo id of a staff message', async () => {
    const f = await fixture();
    const q = await queued(f);
    const t = { threadId: q.command.threadId, threadType: 'user' as const };
    await f.fake.inject(
      own(f, t, '1001', { origin: 'staff', externalMessageId: q.command.externalMessageId }),
    );
    await drained(f, q.outcomes, 4);
    for (const row of (await snapshot(f)).messages)
      expect(row.zalo_msg_id ?? '').not.toMatch(/^cli\./);
  });

  it('keeps an own message whose client id a customer of the group used first', async () => {
    const f = await fixture();
    const t = { threadId: `t-${uuidv7()}`, threadType: 'group' as const };
    await f.fake.inject(event(f, { ...t, cliMsgId: '1001' } as Partial<InboundMessage>));
    await f.fake.inject(own(f, t, '1001'));
    await f.fake.inject(own(f, t, '1001'));
    await drained(f, consume(f), 6);
    const origins = (await visible(f)).map((m) => m.origin).sort();
    expect(origins).toEqual(['customer', 'other_device']);
  });

  it('merges the synced copy of a staff message once its echo brings both ids', async () => {
    const f = await fixture();
    const q = await queued(f);
    const t = { threadId: q.command.threadId, threadType: 'user' as const };
    await f.fake.inject(own(f, t, '1001'));
    await f.fake.inject(
      own(f, t, '1001', {
        origin: 'staff',
        externalMessageId: q.command.externalMessageId,
        externalEventId: '555',
      }),
    );
    await f.fake.inject(own(f, t, '1001'));
    await drained(f, q.outcomes, 8);
    const rows = (await visible(f)).filter((m) => m.origin !== 'customer');
    expect(rows).toMatchObject([{ id: q.id, zalo_msg_id: '555', send_status: 'sent' }]);
  });

  it('marks a recalled one, and nobody else with the same client id', async () => {
    const f = await fixture();
    const t = { threadId: `t-${uuidv7()}`, threadType: 'user' as const };
    const other = { threadId: `t-${uuidv7()}`, threadType: 'user' as const };
    await f.fake.inject(own(f, t, '1001'));
    await f.fake.inject(own(f, other, '1001'));
    await f.fake.inject(own(f, t, '1002'));
    await f.fake.inject(
      inboundRecallSchema.parse({
        type: 'recall',
        tenantId: f.tenantId,
        channelAccountId: f.channelAccountId,
        externalEventId: '900',
        recalledMsgId: '555',
        recalledCliMsgId: '1001',
        ...t,
        senderUid: null,
        isSelf: true,
        ts: new Date().toISOString(),
        receivedAt: new Date().toISOString(),
      }),
    );
    await drained(f, consume(f), 8);
    const rows = await visible(f);
    expect(rows).toHaveLength(3);
    expect(rows.filter((m) => m.recalled_at !== null)).toHaveLength(1);
    // The Zalo id that arrives later finds the pending recall and the same row.
    await f.fake.inject(own(f, t, '1001', { externalEventId: '555' }));
    await drained(f, consume(f), 1);
    const row = (await visible(f)).filter((m) => m.recalled_at !== null);
    expect(row).toMatchObject([{ zalo_msg_id: '555' }]);
  });
});
