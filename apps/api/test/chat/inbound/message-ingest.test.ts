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
import { messageHandler } from '../../../src/modules/chat/inbound/message-ingest.js';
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
    customers: (
      await tx.execute<{ id: string; display_name: string | null }>(sql`
      SELECT id, display_name FROM customers WHERE primary_branch_id IN (SELECT branch_id FROM channel_accounts WHERE id = ${f.channelAccountId})`)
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
