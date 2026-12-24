import { PLATFORM_BLOCKED_GLOBAL_IDS } from '@spamkt/shared';
import { Writable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  inboundMessageSchema,
  type InboundMessage,
  ZALO_CORE_GROUP,
  zaloEventsStreamKey,
  zaloProfileCommandKey,
  zaloProfileReplyKey,
  zaloProfileRequestSchema,
  type ZaloProfileReply,
} from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { branches, users } from '../../../src/db/schema/index.js';
import { withTenant, closeDatabase } from '../../../src/platform/db/index.js';
import { createChannelAccount } from '../../../src/modules/channel/channel-account.repository.js';
import {
  createIngestProcessor,
  type IngestHandlers,
  lockAccount,
  type ProfileHint,
} from '../../../src/modules/channel/inbound/ingest.js';
import {
  CoreStreamConsumer,
  createIngestLogger,
} from '../../../src/modules/channel/inbound/core-consumer.js';
import {
  createMessageHandler,
  createProfileLogger,
  messageHandler,
} from '../../../src/modules/chat/inbound/message-ingest.js';
import {
  createProfileHint,
  requestZaloProfile,
} from '../../../src/modules/channel/inbound/profile-client.js';
import { processDueProfileLookups } from '../../../src/modules/channel/inbound/profile-sweep.js';
import {
  parseStreamRecord,
  type StreamRecord,
} from '../../../src/modules/channel/inbound/stream-record.js';
import { findOrCreateCustomer } from '../../../src/modules/chat/inbound/thread.repository.js';
import { saveProfileAvatarSource } from '../../../src/modules/channel/channel-avatar.js';
import { linkZaloPhone } from '../../../src/modules/customer/zalo-profile-link.js';
import { phoneBlindIndex } from '../../../src/modules/customer/customer-write.service.js';
import { CryptoService } from '../../../src/platform/crypto/crypto.service.js';
import { keyCheckValue } from '../../../src/platform/crypto/key-provider.js';
import { TenantKeyRepository } from '../../../src/platform/crypto/tenant-key.repository.js';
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
const destination = new Writable({
  write(chunk: Buffer, _encoding, done) {
    logs.push(chunk.toString());
    done();
  },
});
const logger = createIngestLogger('debug', destination);
async function fixture(tenantId = '') {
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
  const fake = new FakeChannel();
  await fake.start(scope);
  let replay = false;
  fake.onEvent(async (event) => {
    if (event.type !== 'message') return;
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
function consume(f: Fixture, handler: IngestHandlers['message'] = messageHandler) {
  const processor = createIngestProcessor({ message: handler });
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
        zalo_msg_id: string;
        text: string;
        sender_uid: string;
        sender_name: string;
        sent_at: string;
        provider_ts: string;
        recalled_at: string | null;
      }>(sql`
      SELECT id, zalo_msg_id, text, sender_uid, sender_name, sent_at, provider_ts, recalled_at FROM messages WHERE channel_account_id = ${f.channelAccountId}`)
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
  expect(logs.join('')).not.toContain('+84');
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
describe('message ingest', () => {
  it('deduplicates live delivery and two catch-up items before customer writes', async () => {
    const f = await fixture();
    const m = event(f);
    await f.fake.inject(m);
    f.setReplay();
    await f.fake.inject(m);
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 6);
    const data = await snapshot(f);
    for (const rows of Object.values(data)) expect(rows).toHaveLength(1);
    expect(data.messages[0]?.zalo_msg_id).toBe(m.externalEventId);
    const b = await fixture();
    const hidden = await snapshot(f, b.tenantId);
    for (const rows of Object.values(hidden)) expect(rows).toHaveLength(0);
  });
  it('rolls back after message insertion then retries and acknowledges once committed', async () => {
    const f = await fixture();
    await f.fake.inject(event(f));
    let allow = false;
    const outcomes = consume(f, async (...args) => {
      await messageHandler(...args);
      if (!allow) throw Object.assign(new Error('SIMULATED_DEATH'), { code: 'SIMULATED_DEATH' });
    });
    await vi.waitFor(() => expect(outcomes).toContain('retry'));
    expect((await snapshot(f)).messages).toHaveLength(0);
    expect(
      (
        (await redis.xpending(zaloEventsStreamKey(f.channelAccountId), ZALO_CORE_GROUP)) as [number]
      )[0],
    ).toBe(1);
    allow = true;
    await drained(f, outcomes, 2);
    for (const rows of Object.values(await snapshot(f))) expect(rows).toHaveLength(1);
  });
  it('keeps the same uid separate across accounts and branches', async () => {
    const a = await fixture();
    const b = await fixture(a.tenantId);
    const m = event(a);
    await a.fake.inject(m);
    await b.fake.inject({ ...m, channelAccountId: b.channelAccountId });
    const oa = consume(a);
    const ob = consume(b);
    await drained(a, oa, 2);
    await drained(b, ob, 2);
    const da = await snapshot(a);
    const db = await snapshot(b);
    expect(da.customers).toHaveLength(1);
    expect(db.customers).toHaveLength(1);
    expect(da.customers[0]?.id).not.toBe(db.customers[0]?.id);
    expect(da.conversations).toHaveLength(1);
    expect(db.conversations).toHaveLength(1);
    expect(da.conversations[0]?.id).not.toBe(db.conversations[0]?.id);
  });
  it('orders by provider time, sets waiting for other_device, and opens on inbound', async () => {
    const f = await fixture();
    const base = Date.now() - 60_000;
    const at = (n: number) => new Date(base + n * 1000).toISOString();
    const m = event(f, { ts: at(2) });
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE conversations SET status = 'done', status_at = ${at(2)} WHERE channel_account_id = ${f.channelAccountId}`,
      ),
    );
    await f.fake.inject({ ...m, externalEventId: uuidv7(), ts: at(1) });
    await drained(f, outcomes, 4);
    let data = await snapshot(f);
    expect(data.conversations[0]).toMatchObject({
      status: 'done',
      last_message_id: data.messages.find((x) => x.zalo_msg_id === m.externalEventId)!.id,
    });
    await f.fake.inject({
      ...m,
      externalEventId: uuidv7(),
      ts: at(3),
      direction: 'outbound',
      origin: 'other_device',
      externalMessageId: null,
    });
    await drained(f, outcomes, 6);
    expect((await snapshot(f)).conversations[0]?.status).toBe('waiting');
    await f.fake.inject({ ...m, externalEventId: uuidv7(), ts: at(4) });
    await drained(f, outcomes, 8);
    data = await snapshot(f);
    expect(data.conversations[0]?.status).toBe('open');
  });
  it('starts other_device at waiting, fills the customer name, then opens on inbound', async () => {
    const f = await fixture();
    const m = event(f, {
      origin: 'other_device',
      direction: 'outbound',
      ts: new Date(Date.now() - 1000).toISOString(),
    });
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    expect((await snapshot(f)).customers[0]?.display_name).toBeNull();
    expect((await snapshot(f)).conversations[0]?.status).toBe('waiting');
    await f.fake.inject({
      ...m,
      externalEventId: uuidv7(),
      origin: 'customer',
      direction: 'inbound',
      externalMessageId: null,
      ts: m.receivedAt,
    });
    await drained(f, outcomes, 4);
    expect((await snapshot(f)).customers[0]?.display_name).toBe(m.senderName);
    expect((await snapshot(f)).conversations[0]?.status).toBe('open');
  });
  it('stores full group text and sender without creating customers or identities', async () => {
    const f = await fixture();
    const m = event(f, { threadType: 'group', text: '😀'.repeat(20000) });
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    const data = await snapshot(f);
    expect(data.customers).toHaveLength(0);
    expect(data.identities).toHaveLength(0);
    expect(data.conversations[0]).toMatchObject({
      thread_type: 'group',
      customer_id: null,
      title: null,
    });
    expect(data.messages[0]).toMatchObject({
      sender_uid: m.senderUid,
      sender_name: m.senderName,
      text: m.text,
    });
  });
  it('clamps an old provider timestamp and keeps the original provider time', async () => {
    const f = await fixture();
    const m = event(f, { ts: '2020-01-01T00:00:00.000Z' });
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    const data = await snapshot(f);
    expect(data.conversations).toHaveLength(1);
    expect(data.conversations[0]?.last_message_id).toBe(data.messages[0]!.id);
    expect(data.conversations[0]?.status).toBe('new');
    expect(Date.parse(data.conversations[0]!.last_message_at)).toBe(Date.parse(m.receivedAt));
    const row = data.messages[0]!;
    expect(Date.parse(row.sent_at)).toBe(Date.parse(m.receivedAt));
    expect(Date.parse(row.provider_ts)).toBe(Date.parse(m.ts!));
  });
  it.each([
    ['old', 'customer'],
    ['future', 'customer'],
    ['old', 'other_device'],
    ['future', 'other_device'],
  ] as const)(
    'stores %s %s messages without changing existing conversation state',
    async (age, origin) => {
      const f = await fixture();
      const received = Date.now();
      const m = event(f, { ts: new Date(received - 60_000).toISOString() });
      await f.fake.inject(m);
      const outcomes = consume(f);
      await drained(f, outcomes, 2);
      await withTenant(f.tenantId, (tx) =>
        tx.execute(
          sql`UPDATE conversations SET status = 'done' WHERE channel_account_id = ${f.channelAccountId}`,
        ),
      );
      const before = (await snapshot(f)).conversations;
      const clamped = event(f, {
        threadId: m.threadId,
        ...(origin === 'customer'
          ? { origin: 'customer' as const, direction: 'inbound' as const }
          : { origin: 'other_device' as const, direction: 'outbound' as const }),
        ts:
          age === 'old' ? '2020-01-01T00:00:00.000Z' : new Date(received + 3_600_000).toISOString(),
        receivedAt: new Date(received).toISOString(),
      });
      await f.fake.inject(clamped);
      await drained(f, outcomes, 4);
      const stored = await snapshot(f);
      expect(stored.conversations).toEqual(before);
      expect(stored.messages).toHaveLength(2);
      const row = stored.messages.find((item) => item.zalo_msg_id === clamped.externalEventId)!;
      expect(Date.parse(row.sent_at)).toBe(Date.parse(clamped.receivedAt));
      expect(Date.parse(row.provider_ts)).toBe(Date.parse(clamped.ts!));
      const valid = event(f, {
        threadId: m.threadId,
        ts: new Date(received + 1000).toISOString(),
        receivedAt: new Date(received + 1000).toISOString(),
      });
      await f.fake.inject(valid);
      await drained(f, outcomes, 6);
      const after = await snapshot(f);
      const latest = after.messages.find((item) => item.zalo_msg_id === valid.externalEventId)!;
      expect(after.conversations[0]).toMatchObject({
        status: 'new',
        last_message_id: latest.id,
        last_message_preview: valid.text,
        last_message_direction: 'inbound',
      });
      expect(Date.parse(after.conversations[0]!.last_message_at)).toBe(Date.parse(valid.ts!));
      expect(Date.parse(after.conversations[0]!.last_inbound_at!)).toBe(Date.parse(valid.ts!));
      expect(Date.parse(after.conversations[0]!.status_at)).toBe(Date.parse(valid.ts!));
    },
  );
  it('claims a recall placeholder and suppresses recalled and media previews', async () => {
    const f = await fixture();
    const m = event(f);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`
      INSERT INTO message_keys (id, tenant_id, channel_account_id, kind, key, pending_recall_at)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${f.channelAccountId}, 'zalo_msg_id', ${m.externalEventId}, ${m.receivedAt})`),
    );
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    let data = await snapshot(f);
    expect(Date.parse(data.messages[0]!.recalled_at!)).toBe(Date.parse(m.receivedAt));
    expect(data.conversations[0]?.last_message_preview).toBeNull();
    await f.fake.inject({
      ...m,
      externalEventId: uuidv7(),
      msgType: 'chat.photo',
      ts: new Date(Date.parse(m.receivedAt) + 1000).toISOString(),
    });
    await drained(f, outcomes, 4);
    data = await snapshot(f);
    expect(data.messages).toHaveLength(2);
    expect(data.conversations[0]?.last_message_preview).toBeNull();
  });
  it('stores a sticker without an attachment row and a link with its address (S2-21c)', async () => {
    const f = await fixture();
    const at = Date.now() - 10_000;
    const ts = (i: number) => new Date(at + i * 1000).toISOString();
    const att = (href: string | null) => ({ href, thumb: null, description: null, params: null });
    const uid = `uid-${uuidv7()}`;
    secrets.push(uid);
    const msg = (over: Partial<InboundMessage>) =>
      event(f, { threadId: uid, senderUid: uid, ...over });
    const sticker = msg({
      msgType: 'chat.sticker',
      text: null,
      ts: ts(0),
      attachment: { ...att(null), params: '{"id":1,"catId":2,"type":7}' },
    });
    const photo = msg({
      msgType: 'chat.photo',
      text: null,
      ts: ts(1),
      attachment: att('https://photo.example.vn/a.jpg'),
    });
    const titled = msg({
      msgType: 'chat.recommended',
      text: 'Bảng giá spa',
      ts: ts(2),
      attachment: att('https://spa.example.vn/gia?x=1'),
    });
    const bare = msg({
      msgType: 'chat.recommended',
      text: null,
      ts: ts(3),
      attachment: att('https://spa.example.vn/khuyen-mai'),
    });
    const unsafe = msg({
      msgType: 'chat.recommended',
      text: 'Bad',
      ts: ts(4),
      attachment: att('javascript:alert(1)'),
    });
    const outcomes = consume(f);
    for (const m of [sticker, photo, titled]) await f.fake.inject(m);
    await drained(f, outcomes, 6);
    let preview = (await snapshot(f)).conversations[0]?.last_message_preview;
    expect(preview).toBe('Bảng giá spa');
    await f.fake.inject(bare);
    await drained(f, outcomes, 8);
    preview = (await snapshot(f)).conversations[0]?.last_message_preview;
    expect(preview).toBe('https://spa.example.vn/khuyen-mai');
    await f.fake.inject(unsafe);
    await drained(f, outcomes, 10);
    const rows = await withTenant(f.tenantId, async (tx) => {
      const { rows } = await tx.execute<{
        zalo_msg_id: string;
        content_kind: string;
        link_url: string | null;
        attachments: number;
      }>(sql`SELECT m.zalo_msg_id, m.content_kind, m.link_url,
          (SELECT count(*)::int FROM attachments a WHERE a.message_id = m.id) AS attachments
        FROM messages m WHERE m.channel_account_id = ${f.channelAccountId}`);
      return new Map(rows.map((r) => [r.zalo_msg_id, r]));
    });
    expect(rows.get(sticker.externalEventId)).toMatchObject({
      content_kind: 'sticker',
      link_url: null,
      attachments: 0,
    });
    expect(rows.get(photo.externalEventId)).toMatchObject({
      content_kind: 'photo',
      attachments: 1,
    });
    expect(rows.get(titled.externalEventId)).toMatchObject({
      content_kind: 'link',
      link_url: 'https://spa.example.vn/gia?x=1',
      attachments: 0,
    });
    expect(rows.get(bare.externalEventId)?.link_url).toBe('https://spa.example.vn/khuyen-mai');
    expect(rows.get(unsafe.externalEventId)).toMatchObject({
      content_kind: 'link',
      link_url: null,
      attachments: 0,
    });
    await expect(
      withTenant(f.tenantId, (tx) =>
        tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, zalo_msg_id, received_at,
          link_url) SELECT ${uuidv7()}, tenant_id, now(), conversation_id, channel_account_id,
          direction, origin, msg_type, 'text', ${uuidv7()}, now(), 'https://x.example.vn'
          FROM messages WHERE channel_account_id = ${f.channelAccountId} LIMIT 1`),
      ),
    ).rejects.toMatchObject({ cause: { constraint: 'messages_link_url' } });
  });
  it('queues a sticker with a resolved image URL as a downloadable sticker attachment', async () => {
    const f = await fixture();
    const STICKER_URL = 'https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=501&size=130';
    const sticker = event(f, {
      msgType: 'chat.sticker',
      text: null,
      attachment: {
        href: STICKER_URL,
        thumb: null,
        description: null,
        params: '{"id":501,"catId":12,"type":7}',
      },
    });
    const outcomes = consume(f);
    await f.fake.inject(sticker);
    await drained(f, outcomes, 2);
    const stored = await withTenant(f.tenantId, async (tx) => {
      const attachments = await tx.execute<{
        kind: string;
        status: string;
        source_url: string | null;
      }>(sql`SELECT a.kind, a.status, a.source_url FROM attachments a
        JOIN messages m ON m.tenant_id = a.tenant_id AND m.id = a.message_id
        WHERE m.channel_account_id = ${f.channelAccountId}`);
      const jobs = (
        await tx.execute<{ payload: { type: string; data: { messageId: string } } }>(sql`
          SELECT payload FROM outbox_events WHERE event_type = 'queue.job'
            AND payload->>'type' = 'media.download'`)
      ).rows;
      const message = (
        await tx.execute<{ id: string }>(sql`SELECT id FROM messages
          WHERE channel_account_id = ${f.channelAccountId}`)
      ).rows[0]!;
      return { attachments: attachments.rows, jobs, messageId: message.id };
    });
    expect(stored.attachments).toEqual([
      { kind: 'sticker', status: 'pending', source_url: STICKER_URL },
    ]);
    expect(stored.jobs.map((j) => j.payload.data.messageId)).toEqual([stored.messageId]);
  });
});

// S3-15d2 (US-PUSH-03,05; brainstorm §3.7; invariants 1,4,10): producer under real RLS.
// S15-15e: contact rows are written by spa_gateway (the only writer of synced columns).
async function syncedContact(
  f: Fixture,
  kind: 'user' | 'group',
  externalId: string,
  globalId: string | null = null,
) {
  const id = uuidv7();
  await onGatewayConnection(async (query) => {
    await query('BEGIN');
    try {
      await query("SELECT set_config('app.tenant_id', $1, true)", [f.tenantId]);
      await query(
        `INSERT INTO channel_contacts (tenant_id, id, channel_account_id, kind, external_id,
           display_name, global_id, is_friend, member_count, last_synced_at)
         VALUES ($1, $2, $3, $4, $5, NULL, $7, $6, NULL, now())`,
        [
          f.tenantId,
          id,
          f.channelAccountId,
          kind,
          externalId,
          kind === 'user' ? true : null,
          globalId,
        ],
      );
      await query('COMMIT');
    } catch (error) {
      await query('ROLLBACK');
      throw error;
    }
  });
  return id;
}
async function excludeContact(f: Fixture, contactId: string) {
  await withTenant(f.tenantId, async (tx) => {
    const owner = (await tx.execute<{ id: string }>(sql`SELECT id FROM users LIMIT 1`)).rows[0]!;
    await tx.execute(sql`UPDATE channel_contacts SET excluded_at = now(),
      excluded_by_user_id = ${owner.id}, updated_at = now() WHERE id = ${contactId}`);
  });
}
const rawRows = (f: Fixture, m: InboundMessage) =>
  withTenant(
    f.tenantId,
    async (tx) =>
      (
        await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM channel_events_raw
          WHERE channel_account_id = ${f.channelAccountId} AND external_event_id = ${m.externalEventId}`)
      ).rows[0]!.n,
  );
describe('excluded group contacts (S15-15e)', () => {
  it('keeps the raw row of an excluded group message but writes no message or conversation', async () => {
    const f = await fixture();
    const group = `grp-${uuidv7()}`;
    await excludeContact(f, await syncedContact(f, 'group', group));
    const m = event(f, { threadType: 'group', threadId: group });
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    expect(await rawRows(f, m)).toBe(1);
    const data = await snapshot(f);
    expect(data.messages).toEqual([]);
    expect(data.conversations).toEqual([]);
    expect(data.customers).toEqual([]);
  });
  it('stores a message of the same group while it is not excluded', async () => {
    const f = await fixture();
    const group = `grp-${uuidv7()}`;
    await syncedContact(f, 'group', group);
    const m = event(f, { threadType: 'group', threadId: group });
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    const data = await snapshot(f);
    expect(data.messages).toHaveLength(1);
    expect(data.conversations).toMatchObject([{ thread_type: 'group' }]);
  });
  it('keeps the raw row of a platform-blocked Zalo system account but creates nothing', async () => {
    const f = await fixture();
    const m = event(f);
    await syncedContact(f, 'user', m.threadId, PLATFORM_BLOCKED_GLOBAL_IDS[0]!);
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    expect(await rawRows(f, m)).toBe(1);
    const data = await snapshot(f);
    expect(data.messages).toEqual([]);
    expect(data.conversations).toEqual([]);
    expect(data.customers).toEqual([]);
  });
  it('blocks a page on its very first message, by the profile that comes with it', async () => {
    const f = await fixture();
    const m = event(f);
    const reply = {
      status: 'found',
      phone: null,
      globalId: PLATFORM_BLOCKED_GLOBAL_IDS[1]!,
      avatarUrl: null,
      displayName: 'Page',
    } as const;
    await ingestProfile(f, { reply }, m);
    expect(await rawRows(f, m)).toBe(1);
    const data = await snapshot(f);
    expect([data.messages, data.conversations, data.customers]).toEqual([[], [], []]);
  });
  it('keeps only the raw row of a card Zalo made by itself, and leaves the thread as it was', async () => {
    const f = await fixture();
    const written = event(f);
    const card = event(f, {
      threadId: written.threadId,
      senderUid: written.senderUid,
      msgType: 'chat.ecard',
      text: null,
      automatic: true,
    });
    const alone = event(f, { msgType: 'chat.ecard', text: null, automatic: true });
    await f.fake.inject(written);
    await f.fake.inject(card);
    await f.fake.inject(alone);
    const outcomes = consume(f);
    await drained(f, outcomes, 4);
    expect([await rawRows(f, card), await rawRows(f, alone)]).toEqual([1, 1]);
    const data = await snapshot(f);
    expect(data.messages).toHaveLength(1);
    expect(data.conversations).toMatchObject([
      { thread_id: written.threadId, last_message_preview: written.text },
    ]);
  });
  it('stores a card a person made', async () => {
    const f = await fixture();
    await f.fake.inject(event(f, { msgType: 'chat.ecard', text: null }));
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    expect((await snapshot(f)).messages).toHaveLength(1);
  });
  it('stores a 1-1 message from a user whose friend row is excluded', async () => {
    const f = await fixture();
    const m = event(f);
    await excludeContact(f, await syncedContact(f, 'user', m.threadId));
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    const data = await snapshot(f);
    expect(data.messages).toHaveLength(1);
    expect(data.conversations).toMatchObject([{ thread_type: 'user' }]);
  });
});

const pushJobs = (f: Fixture) =>
  withTenant(
    f.tenantId,
    async (tx) =>
      (
        await tx.execute<{ payload: { data: { messageId: string } } }>(sql`
      SELECT payload FROM outbox_events WHERE event_type = 'queue.job'
        AND payload->>'type' = 'push.deliver'`)
      ).rows,
  );
describe('live message push producer (S3-15d2)', () => {
  it('commits exactly one ids-only job with the message, including redelivery', async () => {
    const f = await fixture();
    const m = event(f, { delivery: 'live' });
    await f.fake.inject(m);
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 4);
    const rows = await pushJobs(f);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload.data).toEqual({ messageId: (await snapshot(f)).messages[0]!.id });
  });
  it.each(['history', 'missing', 'other_device', 'group', 'recalled'] as const)(
    'does not enqueue for %s',
    async (kind) => {
      const f = await fixture();
      const m = event(f, {
        delivery: kind === 'history' ? 'history' : 'live',
        ...(kind === 'group' ? { threadType: 'group' as const } : {}),
        ...(kind === 'other_device'
          ? { origin: 'other_device' as const, direction: 'outbound' as const }
          : {}),
      });
      if (kind === 'recalled')
        await withTenant(f.tenantId, (tx) =>
          tx.execute(sql`
            INSERT INTO message_keys (id, tenant_id, channel_account_id, kind, key, pending_recall_at)
            VALUES (${uuidv7()}, ${f.tenantId}, ${f.channelAccountId}, 'zalo_msg_id', ${m.externalEventId}, now())`),
        );
      if (kind === 'missing') {
        const legacy: Record<string, unknown> = { ...m };
        delete legacy.delivery;
        await f.streams.appendEventJson(f, 'message', legacy);
      } else await f.fake.inject(m);
      const outcomes = consume(f);
      await drained(f, outcomes, kind === 'missing' ? 1 : 2);
      expect((await snapshot(f)).messages).toHaveLength(1);
      expect(await pushJobs(f)).toEqual([]);
    },
  );
  // S15-15d: a pulled group history (gateway Ingress.history, delivery `history`) may be pulled
  // again after a failed mark: one message row, no customer, never a push.
  it('stores a group history message delivered twice once and enqueues no push', async () => {
    const f = await fixture();
    const m = event(f, { threadType: 'group', delivery: 'history' });
    await f.fake.inject(m);
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 4);
    const data = await snapshot(f);
    expect(data.messages).toHaveLength(1);
    expect(data.messages[0]?.zalo_msg_id).toBe(m.externalEventId);
    expect(data.conversations).toHaveLength(1);
    expect(data.customers).toHaveLength(0);
    expect(await pushJobs(f)).toEqual([]);
  });
  it('rolls back the push job with the message on an ingest failure', async () => {
    const f = await fixture();
    await f.fake.inject(event(f, { delivery: 'live' }));
    let allow = false;
    const outcomes = consume(f, async (...args) => {
      await messageHandler(...args);
      if (!allow) throw Object.assign(new Error('SIMULATED_DEATH'), { code: 'SIMULATED_DEATH' });
    });
    await vi.waitFor(() => expect(outcomes).toContain('retry'));
    expect((await snapshot(f)).messages).toEqual([]);
    expect(await pushJobs(f)).toEqual([]);
    allow = true;
    await drained(f, outcomes, 2);
    expect(await pushJobs(f)).toHaveLength(1);
  });
});

// S6-06b (Q-51 1a; invariants 4, 7): an exact opt-out keyword from the customer commits one
// ids-only `customer.opt_out_detect` job with the message, in the same transaction; anything else
// commits none. The message and its message.received event are written either way.
const optOutJobs = (f: Fixture) =>
  withTenant(
    f.tenantId,
    async (tx) =>
      (
        await tx.execute<{ id: string; payload: { data: Record<string, unknown> } }>(sql`
      SELECT id, payload FROM outbox_events WHERE event_type = 'queue.job'
        AND payload->>'type' = 'customer.opt_out_detect'`)
      ).rows,
  );
const receivedEvents = (f: Fixture) =>
  withTenant(
    f.tenantId,
    async (tx) =>
      (await tx.execute(sql`SELECT id FROM outbox_events WHERE event_type = 'message.received'`))
        .rows,
  );
describe('opt-out keyword producer (S6-06b)', () => {
  it.each(['Dừng.', 'STOP', 'khong nhan tin'])(
    'commits exactly one ids-only job for %s, with the message and its event',
    async (text) => {
      const f = await fixture();
      const m = event(f, { text });
      await f.fake.inject(m);
      const outcomes = consume(f);
      await drained(f, outcomes, 2);
      const data = await snapshot(f);
      expect(data.messages).toHaveLength(1);
      expect(await receivedEvents(f)).toHaveLength(1);
      const jobs = await optOutJobs(f);
      expect(jobs).toHaveLength(1);
      const msg = data.messages[0]!;
      expect(jobs[0]!.payload.data).toEqual({
        messageId: msg.id,
        conversationId: data.conversations[0]!.id,
        sentAt: new Date(msg.sent_at).toISOString(),
      });
      const outbox = await withTenant(f.tenantId, async (tx) =>
        JSON.stringify((await tx.execute(sql`SELECT payload FROM outbox_events`)).rows),
      );
      for (const leak of [text, 'Dừng', 'dung', 'STOP', 'khong nhan tin']) {
        expect(outbox).not.toContain(leak);
        expect(logs.join('')).not.toContain(leak);
      }
    },
  );
  it.each([
    ['a longer sentence', { text: 'dừng lại nhé' }],
    ['another word after stop', { text: 'stop spam' }],
    ['a non-keyword', { text: 'huy' }],
    ['a text over 200 characters', { text: `dung ${'a'.repeat(250)}` }],
    [
      'a photo',
      {
        text: 'stop',
        msgType: 'chat.photo',
        attachment: {
          href: 'https://example.vn/a.jpg',
          thumb: null,
          description: null,
          params: null,
        },
      },
    ],
    [
      'the spa phone (other_device)',
      { text: 'dừng', origin: 'other_device', direction: 'outbound' },
    ],
  ] as const)('commits no job for %s', async (_label, overrides) => {
    const f = await fixture();
    await f.fake.inject(event(f, overrides as Partial<InboundMessage>));
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    expect((await snapshot(f)).messages).toHaveLength(1);
    expect(await optOutJobs(f)).toEqual([]);
  });
  it('keeps one message and one job when the same message is delivered twice', async () => {
    const f = await fixture();
    const m = event(f, { text: 'dung' });
    await f.fake.inject(m);
    f.setReplay();
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 4);
    expect((await snapshot(f)).messages).toHaveLength(1);
    expect(await optOutJobs(f)).toHaveLength(1);
  });
});

// S15-09d: real tenant transactions and Redis; only the provider reply is supplied by the test.
const master = randomBytes(32);
const crypto = new CryptoService(
  {
    currentVersion: () => 1,
    masterKey: async () => Buffer.from(master),
    fingerprint: async () => keyCheckValue(master),
  },
  new TenantKeyRepository(),
);
const profileLogger = createProfileLogger('debug', destination);
const profiledMessage = createMessageHandler(logger, {
  phoneIndex: (tx, tenant, phone) => phoneBlindIndex(crypto, tx, tenant, phone),
  profileLogger,
});
const phoneHint = (phone = '+84912345678'): ProfileHint => ({
  reply: { status: 'found', phone, globalId: null, avatarUrl: null, displayName: null },
});
async function messageRecord(f: Fixture, m = event(f)): Promise<StreamRecord> {
  secrets.push(m.threadId);
  await f.fake.inject(m);
  const [row] = await redis.xrevrange(
    zaloEventsStreamKey(f.channelAccountId),
    '+',
    '-',
    'COUNT',
    1,
  );
  const parsed = parseStreamRecord(zaloEventsStreamKey(f.channelAccountId), row![0], row![1]);
  if (!parsed.ok) throw new Error('FIXTURE_RECORD_INVALID');
  return parsed.record;
}
async function ingestProfile(
  f: Fixture,
  hint: ProfileHint | null,
  m = event(f),
  handler = profiledMessage,
) {
  const record = await messageRecord(f, m);
  const process = createIngestProcessor({ message: handler }, { profileHint: async () => hint });
  expect(await process(record)).toEqual({ kind: 'ack' });
  return { record, process };
}
const profileState = (f: Fixture) =>
  withTenant(f.tenantId, async (tx) => ({
    customers: (
      await tx.execute<{ id: string; merged: string | null }>(sql`
    SELECT id, merged_into_id AS merged FROM customers`)
    ).rows,
    identities: (
      await tx.execute<{
        customer_id: string;
        kind: string;
        value: string;
        channel_account_id: string | null;
      }>(sql`
    SELECT customer_id, kind, value, channel_account_id FROM customer_identities`)
    ).rows,
    lookups: (
      await tx.execute<{
        uid: string;
        status: string;
        attempts: number;
        last_error: string | null;
        delay: number;
      }>(sql`
    SELECT uid, status, attempts, last_error,
      extract(epoch FROM (next_attempt_at - updated_at))::int AS delay FROM zalo_profile_lookups`)
    ).rows,
    conflicts: (
      await tx.execute<{
        kind: string;
        customer_id: string;
        other_customer_id: string;
        status: string;
      }>(sql`
    SELECT kind, customer_id, other_customer_id, status FROM customer_identity_conflicts`)
    ).rows,
    created: (
      await tx.execute(sql`SELECT id FROM outbox_events WHERE event_type = 'customer.created'`)
    ).rows,
    jobs: (
      await tx.execute<{ payload: { type: string; data: unknown } }>(sql`
    SELECT payload FROM outbox_events WHERE event_type = 'queue.job' AND payload->>'type' = 'channel.profile_sweep'`)
    ).rows,
  }));
async function answering<T>(
  f: Fixture,
  reply: unknown,
  run: () => Promise<T>,
  beforeReply?: () => Promise<void>,
) {
  const reader = redis.duplicate({ maxRetriesPerRequest: 1 });
  reader.on('error', () => undefined);
  let replyKey: string | undefined;
  const started = Date.now();
  try {
    const answer = (async () => {
      const item = await reader.brpop(zaloProfileCommandKey(f.channelAccountId), 3);
      if (!item) throw new Error('PROFILE_COMMAND_NOT_RECEIVED');
      const request = zaloProfileRequestSchema.parse(JSON.parse(item[1]));
      expect(request.tenantId).toBe(f.tenantId);
      expect(request.channelAccountId).toBe(f.channelAccountId);
      expect(request.notAfter).toBeGreaterThan(started);
      await beforeReply?.();
      replyKey = zaloProfileReplyKey(f.channelAccountId, request.requestId);
      await redis.set(
        replyKey,
        typeof reply === 'string' ? reply : JSON.stringify(reply),
        'EX',
        120,
      );
      return request;
    })();
    const [result, request] = await Promise.all([run(), answer]);
    expect(await redis.get(replyKey!)).toBeNull(); // GETDEL consumes sensitive reply data.
    return { result, request };
  } finally {
    reader.disconnect();
    await redis.del(zaloProfileCommandKey(f.channelAccountId), ...(replyKey ? [replyKey] : []));
  }
}
const sweep = (f: Fixture, reply: ZaloProfileReply) =>
  answering(f, reply, () => processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 1000 }));
const due = (f: Fixture) =>
  withTenant(f.tenantId, (tx) =>
    tx.execute(sql`
  UPDATE zalo_profile_lookups SET next_attempt_at = now() - interval '1 second' WHERE status = 'pending'`),
  );

describe('Zalo profile phone linking (S15-09d)', () => {
  it('creates one phone owner, links account B to it, and emits customer.created only once', async () => {
    const a = await fixture();
    const b = await fixture(a.tenantId);
    const first = await ingestProfile(a, phoneHint());
    expect(await first.process(first.record)).toEqual({ kind: 'ack' });
    let state = await profileState(a);
    expect(state.customers).toHaveLength(1);
    expect(state.identities.map((i) => i.kind).sort()).toEqual(['phone', 'zalo_uid']);
    // S15-14 (A17): a phone without a globalId is not done.
    expect(state.lookups).toMatchObject([{ status: 'missing', attempts: 0 }]);
    await ingestProfile(b, phoneHint());
    state = await profileState(a);
    expect(state.customers).toHaveLength(1);
    expect(state.identities).toHaveLength(3);
    expect(new Set(state.identities.map((i) => i.customer_id)).size).toBe(1);
    expect(state.created).toHaveLength(1);
    expect(state.conflicts).toEqual([]);
    expect((await snapshot(a)).conversations[0]?.customer_id).toBe(state.customers[0]!.id);
    expect((await snapshot(b)).conversations[0]?.customer_id).toBe(state.customers[0]!.id);
  });
  it('serializes two accounts receiving the same phone concurrently', async () => {
    const a = await fixture();
    const b = await fixture(a.tenantId);
    // Initialize the real tenant key before racing, so cphone is the serialization under test.
    await withTenant(a.tenantId, (tx) => phoneBlindIndex(crypto, tx, a.tenantId, '+84912345678'));
    await Promise.all([ingestProfile(a, phoneHint()), ingestProfile(b, phoneHint())]);
    const state = await profileState(a);
    expect(state.customers).toHaveLength(1);
    expect(state.identities.filter((i) => i.kind === 'zalo_uid')).toHaveLength(2);
    expect(state.identities.filter((i) => i.kind === 'phone')).toHaveLength(1);
    expect(state.created).toHaveLength(1);
  });
  it('commits messages with a durable pending lookup and an ids-only maintenance job on timeout', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    expect((await snapshot(f)).messages).toHaveLength(1);
    const state = await profileState(f);
    expect(state.lookups).toMatchObject([{ status: 'pending', attempts: 0 }]);
    expect(state.jobs).toHaveLength(1);
    expect(state.jobs[0]?.payload.data).toEqual({});
  });
  it('ignores a shared-schema phone that fails the database E.164 pattern before indexing it', async () => {
    const f = await fixture();
    let indexCalls = 0;
    const handler = createMessageHandler(logger, {
      profileLogger,
      phoneIndex: async () => {
        indexCalls++;
        return Buffer.alloc(32);
      },
    });
    const hint = phoneHint('+841234');
    const m = event(f);
    const { result } = await answering(f, hint.reply, async () => {
      const record = await messageRecord(f, m);
      const process = createIngestProcessor(
        { message: handler },
        { profileHint: createProfileHint(redis, 1000) },
      );
      return process(record);
    });
    expect(result).toEqual({ kind: 'ack' });
    expect(indexCalls).toBe(0);
    const state = await profileState(f);
    expect(state.customers).toHaveLength(1);
    expect(state.created).toHaveLength(1);
    expect(state.identities.map((i) => i.kind)).toEqual(['zalo_uid']);
    expect(state.lookups).toMatchObject([{ status: 'pending', attempts: 0 }]);
    expect(state.jobs).toHaveLength(1);
    expect((await snapshot(f)).messages).toHaveLength(1);
  });
  it.each(['key_provider', 'phone_check'] as const)(
    'rolls back a %s hint failure and still commits the message with a pending lookup',
    async (failure) => {
      const f = await fixture();
      const handler = createMessageHandler(logger, {
        profileLogger,
        phoneIndex: async () => {
          if (failure === 'key_provider') throw new Error('KEY_PROVIDER_FAILED');
          // A real INSERT then fails the bidx CHECK (23514), after the temporary customer/outbox.
          return Buffer.alloc(1);
        },
      });
      await ingestProfile(f, phoneHint(), event(f), handler);
      const state = await profileState(f);
      expect(state.customers).toHaveLength(1);
      expect(state.created).toHaveLength(1);
      expect(state.identities.map((i) => i.kind)).toEqual(['zalo_uid']);
      expect(state.lookups).toMatchObject([{ status: 'pending', attempts: 0 }]);
      expect(state.jobs).toHaveLength(1);
      expect((await snapshot(f)).messages).toHaveLength(1);
    },
  );
  it.each([
    [
      {
        status: 'found',
        phone: null,
        globalId: 'private-global',
        avatarUrl: null,
        displayName: null,
      },
      'done',
    ],
    [
      { status: 'found', phone: null, globalId: null, avatarUrl: null, displayName: null },
      'missing',
    ],
    [
      {
        status: 'found',
        phone: '+84912345678',
        globalId: null,
        avatarUrl: null,
        displayName: null,
      },
      'missing',
    ],
    [{ status: 'missing' }, 'missing'],
    [{ status: 'error', code: 'unavailable' }, 'pending'],
  ] as const)('marks a new uid from reply %j as %s', async (reply, status) => {
    const f = await fixture();
    await ingestProfile(f, { reply });
    expect((await profileState(f)).lookups).toMatchObject([{ status }]);
  });
  it('records a phone conflict on sweep without merging or moving the original message', async () => {
    const a = await fixture();
    const b = await fixture(a.tenantId);
    await ingestProfile(a, phoneHint());
    await ingestProfile(b, null);
    const original = (await snapshot(b)).conversations[0]!.customer_id;
    await sweep(b, phoneHint().reply);
    let state = await profileState(a);
    expect(state.customers).toHaveLength(2);
    expect(state.customers.every((c) => c.merged === null)).toBe(true);
    expect(state.conflicts).toMatchObject([
      { kind: 'phone', customer_id: original, status: 'open' },
    ]);
    expect(state.conflicts[0]!.other_customer_id).not.toBe(original);
    expect((await snapshot(b)).conversations[0]!.customer_id).toBe(original);
    // Repeated conflict detection remains idempotent.
    await withTenant(b.tenantId, (tx) =>
      tx.execute(sql`
      UPDATE zalo_profile_lookups SET status = 'pending', next_attempt_at = now() WHERE channel_account_id = ${b.channelAccountId}`),
    );
    await sweep(b, phoneHint().reply);
    state = await profileState(a);
    expect(state.conflicts).toHaveLength(1);
  });
  it('adds an unclaimed phone to the existing uid owner on sweep', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    const owner = (await profileState(f)).customers[0]!.id;
    await sweep(f, phoneHint().reply);
    const state = await profileState(f);
    expect(state.customers).toHaveLength(1);
    expect(state.identities.filter((i) => i.kind === 'phone')).toMatchObject([
      { customer_id: owner, value: '+84912345678' },
    ]);
    // S15-14b (M17): a phone without a globalId is not done.
    expect(state.lookups).toMatchObject([{ status: 'missing', attempts: 0 }]);
  });
  it('marks a lookup without a uid owner missing instead of leaving it due forever', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`
      INSERT INTO zalo_profile_lookups (tenant_id, channel_account_id, uid)
      VALUES (${f.tenantId}, ${f.channelAccountId}, 'orphan-uid')`),
    );
    await sweep(f, phoneHint().reply);
    const state = await profileState(f);
    expect(state.lookups).toMatchObject([{ status: 'missing', attempts: 0 }]);
    expect(state.customers).toEqual([]);
    expect(state.identities).toEqual([]);
    await processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 30 });
    expect(await redis.llen(zaloProfileCommandKey(f.channelAccountId))).toBe(0);
  });
  it('backs off an invalid sweep phone without trying to link it', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    await sweep(f, phoneHint('+841234').reply);
    const state = await profileState(f);
    expect(state.lookups).toMatchObject([{ status: 'pending', attempts: 1, delay: 60 }]);
    expect(state.identities.map((i) => i.kind)).toEqual(['zalo_uid']);
  });
  it('backs off a sweep key-provider failure and releases its claim', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    const brokenCrypto = new CryptoService(
      {
        currentVersion: () => 1,
        masterKey: async () => {
          throw new Error('KEY_PROVIDER_FAILED');
        },
        fingerprint: async () => keyCheckValue(master),
      },
      new TenantKeyRepository(),
    );
    await answering(f, phoneHint().reply, () =>
      processDueProfileLookups(f.tenantId, { redis, crypto: brokenCrypto, waitMs: 1000 }),
    );
    expect((await profileState(f)).lookups).toMatchObject([
      { status: 'pending', attempts: 1, delay: 60 },
    ]);
    await due(f);
    await sweep(f, phoneHint().reply);
    const state = await profileState(f);
    expect(state.lookups).toMatchObject([{ status: 'missing' }]);
    expect(state.identities.filter((i) => i.kind === 'phone')).toHaveLength(1);
  });
  it('claims a due uid before profile I/O so two concurrent sweeps send only one lookup', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    await answering(
      f,
      phoneHint().reply,
      () => processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 1000 }),
      async () => {
        // The first sweep is waiting for its reply while the second runs against the real DB.
        await processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 30 });
        expect(await redis.llen(zaloProfileCommandKey(f.channelAccountId))).toBe(0);
      },
    );
    const state = await profileState(f);
    expect(state.lookups).toMatchObject([{ status: 'missing', attempts: 0 }]);
    expect(state.identities.filter((i) => i.kind === 'phone')).toHaveLength(1);
  });
  it('sweep with globalId merges a clean provisional', async () => {
    // S15-14b (ADR 0003 M18): synthetic globalId; K already owns it through account A.
    const a = await fixture();
    const b = await fixture(a.tenantId);
    await ingestProfile(a, { reply: { status: 'missing' } });
    await ingestProfile(b, null);
    const kept = (await snapshot(a)).conversations[0]!.customer_id;
    const temp = (await snapshot(b)).conversations[0]!.customer_id;
    expect(temp).not.toBe(kept);
    await withTenant(a.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO customer_global_ids
        (tenant_id, global_id, customer_id, source_channel_account_id)
        VALUES (${a.tenantId}, 'synthetic-gid-sweep', ${kept}, ${a.channelAccountId})`);
      await tx.execute(sql`UPDATE customers SET provisional = true WHERE id = ${temp}`);
    });
    await sweep(b, {
      status: 'found',
      phone: null,
      globalId: 'synthetic-gid-sweep',
      avatarUrl: null,
      displayName: null,
    });
    const state = await profileState(a);
    expect(state.customers).toEqual(
      expect.arrayContaining([
        { id: kept, merged: null },
        { id: temp, merged: kept },
      ]),
    );
    expect(state.identities.filter((i) => i.kind === 'zalo_uid')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ customer_id: kept, channel_account_id: b.channelAccountId }),
      ]),
    );
    expect(state.conflicts).toEqual([]);
    expect((await snapshot(b)).conversations[0]!.customer_id).toBe(kept);
    const lookup = await withTenant(b.tenantId, (tx) =>
      tx.execute(sql`SELECT status FROM zalo_profile_lookups
        WHERE channel_account_id = ${b.channelAccountId}`),
    );
    expect(lookup.rows).toEqual([{ status: 'done' }]);
    const merges = await withTenant(b.tenantId, (tx) =>
      tx.execute(sql`SELECT actor_kind, actor_user_id FROM customer_merges
        WHERE merged_customer_id = ${temp}`),
    );
    expect(merges.rows).toEqual([{ actor_kind: 'system', actor_user_id: null }]);
  });
  it('sweep found without globalId marks missing', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    await sweep(f, {
      status: 'found',
      phone: null,
      globalId: null,
      avatarUrl: null,
      displayName: null,
    });
    const state = await profileState(f);
    expect(state.lookups).toMatchObject([{ status: 'missing', attempts: 0 }]);
    expect(state.identities.map((i) => i.kind)).toEqual(['zalo_uid']);
    expect(
      (await withTenant(f.tenantId, (tx) => tx.execute(sql`SELECT 1 FROM customer_global_ids`)))
        .rows,
    ).toEqual([]);
  });
  it('asks several waiting uids of one account in a single batch call', async () => {
    const f = await fixture();
    const first = event(f);
    const second = event(f);
    await ingestProfile(f, null, first);
    await ingestProfile(f, null, second);
    await due(f);
    const reply = {
      status: 'batch',
      profiles: [
        {
          uid: first.threadId,
          reply: {
            status: 'found',
            phone: null,
            globalId: `g-${uuidv7()}`,
            avatarUrl: null,
            displayName: 'Tên Zalo',
          },
        },
      ],
    };
    const { request } = await answering(f, reply, () =>
      processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 1000 }),
    );
    expect([...(request.uid as string[])].sort()).toEqual([first.threadId, second.threadId].sort());
    const lookups = (await profileState(f)).lookups;
    expect(lookups.find((l) => l.uid === first.threadId)).toMatchObject({ status: 'done' });
    // Asked and not shown: missing, like a single lookup that found nobody.
    expect(lookups.find((l) => l.uid === second.threadId)).toMatchObject({ status: 'missing' });
  });
  it('a lookup refused by our own hourly window never uses up the tries', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    for (let i = 0; i < 12; i++) {
      await due(f);
      await sweep(f, { status: 'error', code: 'rate_limited' });
    }
    expect((await profileState(f)).lookups).toMatchObject([
      { status: 'pending', attempts: 1, delay: 600, last_error: 'rate_limited' },
    ]);
  });
  it('an account without a session never uses up the tries', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    for (let i = 0; i < 12; i++) {
      await due(f);
      await sweep(f, { status: 'error', code: 'not_connected' });
    }
    expect((await profileState(f)).lookups).toMatchObject([
      { status: 'pending', attempts: 1, delay: 1800, last_error: 'not_connected' },
    ]);
  });
  it('a refused lookup joins the next stranger slot of its account', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    await due(f);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO zalo_profile_lookups
          (tenant_id, channel_account_id, uid, status, next_attempt_at)
        SELECT tenant_id, channel_account_id, 'slot', 'pending',
          to_timestamp(660 * (1 + floor(extract(epoch FROM now() + interval '5 seconds') / 660)))
        FROM zalo_profile_lookups`),
    );
    await sweep(f, { status: 'error', code: 'rate_limited' });
    const due2 = await withTenant(
      f.tenantId,
      async (tx) =>
        (await tx.execute(sql`SELECT DISTINCT next_attempt_at FROM zalo_profile_lookups`)).rows,
    );
    expect(due2).toHaveLength(1);
  });
  it('uses the specified backoff and resets failed only when a new message arrives', async () => {
    const f = await fixture();
    const m = event(f);
    await ingestProfile(f, null, m);
    const delays = [60, 300, 1800, 7200, 21600, 21600, 21600, 21600, 21600, 21600];
    for (let i = 0; i < delays.length; i++) {
      await due(f);
      await sweep(f, { status: 'error', code: 'timeout' });
      expect((await profileState(f)).lookups).toMatchObject([
        {
          status: i === 9 ? 'failed' : 'pending',
          attempts: i + 1,
          delay: delays[i],
          last_error: 'timeout',
        },
      ]);
    }
    await ingestProfile(f, null, m);
    expect((await profileState(f)).lookups).toMatchObject([{ status: 'failed', attempts: 10 }]);
    await ingestProfile(f, null, { ...m, externalEventId: uuidv7() });
    const state = await profileState(f);
    expect(state.lookups).toMatchObject([
      { status: 'pending', attempts: 0, last_error: null, delay: 0 },
    ]);
    expect(state.jobs).toHaveLength(2);
    expect((await snapshot(f)).messages).toHaveLength(2);
  });
  it.each([
    ['failed', 0, true],
    ['missing', 8, true],
    ['missing', 6, false],
    ['done', 8, false],
    ['pending', 8, false],
  ] as const)(
    'handles a known uid with %s lookup aged %i days (retry=%s)',
    async (status, days, retry) => {
      const f = await fixture();
      const m = event(f);
      await ingestProfile(f, { reply: { status: 'missing' } }, m);
      await withTenant(f.tenantId, (tx) =>
        tx.execute(sql`
      UPDATE zalo_profile_lookups SET status = ${status}, attempts = 3, last_error = 'timeout',
        updated_at = now() - make_interval(days => ${days}), next_attempt_at = now()
      WHERE channel_account_id = ${f.channelAccountId} AND uid = ${m.threadId}`),
      );
      await ingestProfile(f, null, { ...m, externalEventId: uuidv7() });
      const state = await profileState(f);
      expect(state.lookups).toMatchObject([
        {
          status: retry ? 'pending' : status,
          attempts: retry ? 0 : 3,
          last_error: retry ? null : 'timeout',
        },
      ]);
      expect(state.jobs).toHaveLength(retry ? 1 : 0);
      expect(state.customers).toHaveLength(1);
      expect(state.identities).toHaveLength(1);
      expect((await snapshot(f)).messages).toHaveLength(2);
    },
  );
  it('backs off a missing Redis reply with a timeout code', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    try {
      await processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 30 });
      expect((await profileState(f)).lookups).toMatchObject([
        { status: 'pending', attempts: 1, delay: 60, last_error: 'timeout' },
      ]);
    } finally {
      await redis.del(zaloProfileCommandKey(f.channelAccountId));
    }
  });
  it('creates a separate customer and a uid conflict when this account already addresses the phone owner', async () => {
    const f = await fixture();
    await ingestProfile(f, phoneHint());
    await ingestProfile(f, phoneHint());
    const state = await profileState(f);
    expect(state.customers).toHaveLength(2);
    expect(state.identities.filter((i) => i.kind === 'phone')).toHaveLength(1);
    expect(state.conflicts).toMatchObject([{ kind: 'uid', status: 'open' }]);
    expect(state.created).toHaveLength(2);
  });
  it('keeps a uid owner that already has another phone', async () => {
    const f = await fixture();
    await ingestProfile(f, phoneHint());
    const owner = (await profileState(f)).customers[0]!.id;
    const outcome = await withTenant(f.tenantId, async (tx) =>
      linkZaloPhone(tx, {
        accountId: f.channelAccountId,
        phone: '+84987654321',
        uidOwner: owner,
        bidx: await phoneBlindIndex(crypto, tx, f.tenantId, '+84987654321'),
      }),
    );
    expect(outcome.outcome).toBe('kept');
    expect(
      (await profileState(f)).identities.filter((i) => i.kind === 'phone').map((i) => i.value),
    ).toEqual(['+84912345678']);
  });
  it('keeps an existing uid and phone unchanged on a successful repeated hint', async () => {
    const f = await fixture();
    const m = event(f);
    await ingestProfile(f, phoneHint(), m);
    const before = await profileState(f);
    await ingestProfile(f, phoneHint(), { ...m, externalEventId: uuidv7() });
    const after = await profileState(f);
    expect(after.identities).toHaveLength(before.identities.length);
    expect(after.identities).toEqual(expect.arrayContaining(before.identities));
    expect(after.created).toEqual(before.created);
    expect(after.lookups).toEqual(before.lookups);
    expect(after.conflicts).toEqual([]);
    expect((await snapshot(f)).messages).toHaveLength(2);
  });
  it('does not match the phone owner in another tenant', async () => {
    const a = await fixture();
    const b = await fixture();
    await ingestProfile(a, phoneHint());
    const bidx = await withTenant(a.tenantId, (tx) =>
      phoneBlindIndex(crypto, tx, a.tenantId, '+84912345678'),
    );
    // Even the other tenant's exact blind index must find no owner under spa_app RLS.
    expect(
      await withTenant(b.tenantId, (tx) =>
        linkZaloPhone(tx, {
          accountId: b.channelAccountId,
          uidOwner: null,
          phone: '+84912345678',
          bidx,
        }),
      ),
    ).toMatchObject({ outcome: 'create_with_phone', customerId: null });
    await ingestProfile(b, phoneHint());
    const sa = await profileState(a),
      sb = await profileState(b);
    expect(sa.customers).toHaveLength(1);
    expect(sb.customers).toHaveLength(1);
    expect(sa.customers[0]!.id).not.toBe(sb.customers[0]!.id);
    expect(sb.conflicts).toEqual([]);
  });
  it('ignores removed accounts when sweeping', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`
      UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped', removed_at = now() WHERE id = ${f.channelAccountId}`),
    );
    await processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 30 });
    expect((await profileState(f)).lookups).toMatchObject([{ status: 'pending', attempts: 0 }]);
    expect(await redis.llen(zaloProfileCommandKey(f.channelAccountId))).toBe(0);
  });
  it('bounds a sweep to its requested batch size', async () => {
    const f = await fixture();
    await ingestProfile(f, null);
    await ingestProfile(f, null);
    await answering(f, { status: 'missing' }, () =>
      processDueProfileLookups(f.tenantId, {
        redis,
        crypto,
        waitMs: 1000,
        limit: 1,
      }),
    );
    expect((await profileState(f)).lookups.map((l) => l.status).sort()).toEqual([
      'missing',
      'pending',
    ]);
  });
  it.each([5])(
    'processes at most %s rows when limited and leaves due work for the next pass',
    async (limit) => {
      const f = await fixture();
      for (let i = 0; i < 6; i++) await ingestProfile(f, null);
      const deps = { redis, crypto, waitMs: 0, limit };
      await processDueProfileLookups(f.tenantId, deps);
      let state = await profileState(f);
      expect(state.lookups.filter((l) => l.attempts === 1)).toHaveLength(5);
      expect(state.lookups.filter((l) => l.attempts === 0)).toHaveLength(1);
      await processDueProfileLookups(f.tenantId, deps);
      state = await profileState(f);
      expect(state.lookups.every((l) => l.attempts === 1)).toBe(true);
    },
  );
  it('takes every due row of one account in one pass by default', async () => {
    const f = await fixture();
    for (let i = 0; i < 6; i++) await ingestProfile(f, null);
    await processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 0 });
    expect((await profileState(f)).lookups.map((l) => l.attempts)).toEqual([1, 1, 1, 1, 1, 1]);
  });
  it('uses the Redis profile protocol before ingest and avoids looking up a known uid again', async () => {
    const f = await fixture();
    const m = event(f);
    const record = await messageRecord(f, m);
    const process = createIngestProcessor(
      { message: profiledMessage },
      { profileHint: createProfileHint(redis, 1000) },
    );
    const { result, request } = await answering(f, phoneHint().reply, () => process(record));
    expect(result).toEqual({ kind: 'ack' });
    expect(request.uid).toBe(m.threadId);
    const next = await messageRecord(f, { ...m, externalEventId: uuidv7() });
    expect(await process(next)).toEqual({ kind: 'ack' });
    expect(await redis.llen(zaloProfileCommandKey(f.channelAccountId))).toBe(0);
    expect((await snapshot(f)).messages).toHaveLength(2);
  });
  it.each(['invalid json', '{"status":"found","phone":"invalid","globalId":null}'])(
    'treats malformed reply %s as no hint',
    async (reply) => {
      const f = await fixture();
      const { result } = await answering(f, reply, () =>
        requestZaloProfile(
          redis,
          {
            tenantId: f.tenantId,
            channelAccountId: f.channelAccountId,
            uid: 'private-uid',
          },
          1000,
        ),
      );
      expect(result).toBeNull();
    },
  );
  it('acknowledges despite Redis failure or a throwing hint hook', async () => {
    const f = await fixture();
    const broken = redis.duplicate({
      lazyConnect: true,
      host: '127.0.0.1',
      port: 1,
      retryStrategy: () => null,
    });
    broken.disconnect();
    for (const hint of [
      createProfileHint(broken, 100),
      async () => {
        throw new Error('+84912345678 private-uid');
      },
    ]) {
      const process = createIngestProcessor({ message: profiledMessage }, { profileHint: hint });
      expect(await process(await messageRecord(f))).toEqual({ kind: 'ack' });
    }
    expect((await snapshot(f)).messages).toHaveLength(2);
    expect((await profileState(f)).lookups.every((l) => l.status === 'pending')).toBe(true);
  });
  it.each(['disabled', 'group', 'other_device'] as const)(
    'avoids Redis for %s hints',
    async (kind) => {
      const f = await fixture();
      const m = event(
        f,
        kind === 'group'
          ? { threadType: 'group' }
          : kind === 'other_device'
            ? { origin: 'other_device', direction: 'outbound' }
            : {},
      );
      const record = await messageRecord(f, m);
      expect(await createProfileHint(redis, kind === 'disabled' ? 0 : 100)(record, m)).toBeNull();
      expect(await redis.llen(zaloProfileCommandKey(f.channelAccountId))).toBe(0);
    },
  );
  it('logs only declared profile outcomes', async () => {
    const f = await fixture();
    await ingestProfile(f, phoneHint());
    const lines = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.msg === 'zalo_profile.link');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(typeof line.outcome).toBe('string');
      expect(
        Object.keys(line).filter(
          (k) => !['level', 'time', 'pid', 'hostname', 'service', 'msg', 'outcome'].includes(k),
        ),
      ).toEqual([]);
    }
  });
});

describe('zalo_sync promotion (S15-22b)', () => {
  /** A customer as the friend-list sweep creates it, with its uid identity on the fixture account. */
  async function seedCustomer(f: Fixture, uid: string, source: 'zalo_sync' | 'zalo') {
    return withTenant(f.tenantId, async (tx) => {
      const locked = await lockAccount(tx, f.channelAccountId, 'event');
      return findOrCreateCustomer(tx, locked, uid, `seed-${uuidv7()}`, null, null, source);
    });
  }
  const sourceOf = (f: Fixture, id: string) =>
    withTenant(
      f.tenantId,
      async (tx) =>
        (await tx.execute<{ source: string }>(sql`SELECT source FROM customers WHERE id = ${id}`))
          .rows[0]!.source,
    );

  it('moves a zalo_sync customer to zalo on a 1-1 customer message, once, across redelivery', async () => {
    const f = await fixture();
    const m = event(f);
    const id = await seedCustomer(f, m.threadId, 'zalo_sync');
    expect(await sourceOf(f, id)).toBe('zalo_sync');
    await f.fake.inject(m);
    f.setReplay();
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 4);
    expect(await sourceOf(f, id)).toBe('zalo');
    const data = await snapshot(f);
    expect(data.messages).toHaveLength(1);
    expect(data.customers.map((c) => c.id)).toEqual([id]);
  });
  it('keeps zalo_sync on an other_device message and promotes on the next customer message', async () => {
    const f = await fixture();
    const m = event(f, {
      origin: 'other_device',
      direction: 'outbound',
      ts: new Date(Date.now() - 1000).toISOString(),
    });
    const id = await seedCustomer(f, m.threadId, 'zalo_sync');
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    expect(await sourceOf(f, id)).toBe('zalo_sync');
    await f.fake.inject({
      ...m,
      externalEventId: uuidv7(),
      origin: 'customer',
      direction: 'inbound',
      externalMessageId: null,
      ts: m.receivedAt,
    });
    await drained(f, outcomes, 4);
    expect(await sourceOf(f, id)).toBe('zalo');
  });
  it('keeps zalo_sync on a group message from the same uid and creates no customer', async () => {
    const f = await fixture();
    const m = event(f, { threadType: 'group', threadId: `grp-${uuidv7()}` });
    const id = await seedCustomer(f, m.senderUid!, 'zalo_sync');
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    expect(await sourceOf(f, id)).toBe('zalo_sync');
    const data = await snapshot(f);
    expect(data.messages).toHaveLength(1);
    expect(data.customers.map((c) => c.id)).toEqual([id]);
  });
  it('leaves a manual customer with a zalo_uid identity manual', async () => {
    const f = await fixture();
    const m = event(f);
    const id = uuidv7();
    await withTenant(f.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, provisional)
        VALUES (${id}, ${f.tenantId}, 'manual', false)`);
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, channel_account_id, value, display_name)
        VALUES (${uuidv7()}, ${f.tenantId}, ${id}, 'zalo_uid', ${f.channelAccountId}, ${m.threadId}, NULL)`);
    });
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    expect(await sourceOf(f, id)).toBe('manual');
    expect((await snapshot(f)).messages).toHaveLength(1);
  });
  it('leaves a zalo customer zalo', async () => {
    const f = await fixture();
    const m = event(f);
    const id = await seedCustomer(f, m.threadId, 'zalo');
    await f.fake.inject(m);
    const outcomes = consume(f);
    await drained(f, outcomes, 2);
    expect(await sourceOf(f, id)).toBe('zalo');
  });
});

// S26-01c: the inline profile hint stores the avatar source best-effort (real DB, no Zalo).
const AVATAR_A = 'https://s120-ava-talk.zadn.vn/a/first.jpg';
const AVATAR_B = 'https://s120-ava-talk.zadn.vn/b/second.jpg';
const avatarHint = (avatarUrl: string | null): ProfileHint => ({
  reply: { status: 'found', phone: null, globalId: null, avatarUrl, displayName: null },
});
const avatarRows = (f: Fixture) =>
  withTenant(
    f.tenantId,
    async (tx) =>
      (
        await tx.execute<{
          kind: string;
          external_id: string;
          source_url: string;
          status: string;
          updated_at: string;
        }>(sql`SELECT kind, external_id, source_url, status, updated_at::text AS updated_at
        FROM channel_avatars ORDER BY external_id`)
      ).rows,
  );
const avatarHandler = (saveAvatar: typeof saveProfileAvatarSource) =>
  createMessageHandler(logger, { profileLogger, saveAvatar });

describe('profile hint Zalo display name', () => {
  it('uses the inline profile displayName when the message carries no sender name', async () => {
    const f = await fixture();
    const m = event(f, { senderName: null });
    await ingestProfile(
      f,
      {
        reply: {
          status: 'found',
          phone: null,
          globalId: null,
          avatarUrl: null,
          displayName: '  Chị Hoa  ',
        },
      },
      m,
    );
    expect((await snapshot(f)).customers[0]?.display_name).toBe('Chị Hoa');
    const identity = await withTenant(f.tenantId, async (tx) => {
      const r = await tx.execute<{ display_name: string | null }>(sql`
        SELECT display_name FROM customer_identities
        WHERE kind = 'zalo_uid' AND channel_account_id = ${f.channelAccountId} AND value = ${m.threadId}`);
      return r.rows[0]?.display_name;
    });
    expect(identity).toBe('Chị Hoa');
  });
});

describe('profile hint avatar source (S26-01c)', () => {
  it('stores one pending user row for a customer text with an avatar hint', async () => {
    const f = await fixture();
    const m = event(f);
    await ingestProfile(f, avatarHint(AVATAR_A), m);
    expect(await avatarRows(f)).toMatchObject([
      { kind: 'user', external_id: m.threadId, source_url: AVATAR_A, status: 'pending' },
    ]);
    expect((await snapshot(f)).messages).toHaveLength(1);
  });

  it('stores nothing without an avatar url', async () => {
    const f = await fixture();
    await ingestProfile(f, avatarHint(null));
    expect(await avatarRows(f)).toEqual([]);
  });

  it('stores nothing for other_device or group messages', async () => {
    const f = await fixture();
    await ingestProfile(
      f,
      avatarHint(AVATAR_A),
      event(f, { direction: 'outbound', origin: 'other_device', externalMessageId: null }),
    );
    await ingestProfile(
      f,
      avatarHint(AVATAR_A),
      event(f, { threadType: 'group', threadId: `grp-${uuidv7()}` }),
    );
    expect(await avatarRows(f)).toEqual([]);
  });

  it('keeps the message, conversation and customer when saveAvatar throws', async () => {
    const f = await fixture();
    const handler = avatarHandler(async () => {
      throw new Error('AVATAR_FAILED');
    });
    await ingestProfile(f, avatarHint(AVATAR_A), event(f), handler);
    const data = await snapshot(f);
    expect(data.messages).toHaveLength(1);
    expect(data.conversations).toHaveLength(1);
    expect((await profileState(f)).customers).toHaveLength(1);
    expect(await redis.xlen(f.streams.deadLetterKey)).toBe(0);
    expect(await avatarRows(f)).toEqual([]);
  });

  it('recovers from a real database error inside the helper savepoint', async () => {
    const f = await fixture();
    // An external_id with a space violates the channel_avatars CHECK inside the helper's savepoint.
    const handler = avatarHandler((tx, i) => saveProfileAvatarSource(tx, { ...i, uid: 'bad uid' }));
    await ingestProfile(f, avatarHint(AVATAR_A), event(f), handler);
    expect((await snapshot(f)).messages).toHaveLength(1);
    expect(await avatarRows(f)).toEqual([]);
    expect(await redis.xlen(f.streams.deadLetterKey)).toBe(0);
  });

  it('is idempotent on replay and never overwrites an existing url', async () => {
    const f = await fixture();
    const first = event(f);
    await ingestProfile(f, avatarHint(AVATAR_A), first);
    const [before] = await avatarRows(f);
    const again = () => event(f, { threadId: first.threadId, senderUid: first.senderUid });
    await ingestProfile(f, avatarHint(AVATAR_A), again());
    await ingestProfile(f, avatarHint(AVATAR_B), again());
    const rows = await avatarRows(f);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(before);
    expect(rows[0]!.source_url).toBe(AVATAR_A);
  });

  it('fills an existing row that has no source url', async () => {
    const f = await fixture();
    const m = event(f);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO channel_avatars (tenant_id, id, channel_account_id, kind, external_id)
        VALUES (${f.tenantId}, ${uuidv7()}, ${f.channelAccountId}, 'user', ${m.threadId})`),
    );
    await ingestProfile(f, avatarHint(AVATAR_A), m);
    expect((await avatarRows(f))[0]).toMatchObject({ source_url: AVATAR_A, status: 'pending' });
  });
});
