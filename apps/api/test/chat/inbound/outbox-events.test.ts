import { v7 as uuidv7 } from 'uuid';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import { messageHandler } from '../../../src/modules/chat/inbound/message-ingest.js';
import { messageReceivedEventSchema } from '../../../src/modules/chat/chat-events.js';
import {
  applyConversation,
  clearPreviewIfLast,
  lockConversationState,
  repointLastMessage,
} from '../../../src/modules/chat/inbound/thread.repository.js';
import { events, harness, message, type IngestFixture } from '../../support/core-ingest.js';

const h = harness();
afterEach(() => h.stop());
afterAll(async () => {
  try {
    await h.cleanup();
  } finally {
    await closeDatabase();
  }
});
async function snapshot(f: IngestFixture) {
  return withTenant(f.tenantId, async (tx) => ({
    messages: (
      await tx.execute<{ id: string }>(
        sql`SELECT id FROM messages WHERE channel_account_id = ${f.channelAccountId}`,
      )
    ).rows,
    attachments: (
      await tx.execute<{
        status: string;
        source_url: string | null;
        error_code: string | null;
      }>(sql`
      SELECT status, source_url, error_code FROM attachments WHERE message_id IN
        (SELECT id FROM messages WHERE channel_account_id = ${f.channelAccountId})`)
    ).rows,
  }));
}
describe('transactional chat events', () => {
  it('emits a fresh snapshot when a later change in the transaction changes status or time', async () => {
    const f = await h.fixture();
    const m = message(f);
    const o = h.consume(f);
    await f.fake.inject(m);
    await h.drained(f, o, 1);
    const first = (await snapshot(f)).messages[0]!.id;
    await f.fake.inject({
      ...m,
      externalEventId: uuidv7(),
      ts: new Date(Date.parse(m.receivedAt) + 1000).toISOString(),
    });
    await h.drained(f, o, 2);
    await withTenant(f.tenantId, async (tx) => {
      const row = (
        await tx.execute<{ id: string }>(
          sql`SELECT id FROM conversations WHERE channel_account_id = ${f.channelAccountId}`,
        )
      ).rows[0]!;
      const current = await lockConversationState(tx, row.id);
      await repointLastMessage(tx, row.id, current.lastMessageId!, first);
      await clearPreviewIfLast(tx, row.id, first);
      await clearPreviewIfLast(tx, row.id, first);
      await applyConversation(tx, row.id, {
        ...current,
        lastMessageId: first,
        lastMessagePreview: null,
        status: 'done',
        lastMessageAt: new Date(Date.parse(current.lastMessageAt) + 1000).toISOString(),
      });
    });
    expect((await events(f)).filter((e) => e.event_type === 'conversation.updated')).toHaveLength(
      4,
    );
    const latest = (await events(f)).filter((e) => e.event_type === 'conversation.updated');
    expect(
      latest.some(
        (e) =>
          e.payload.status === 'done' &&
          e.payload.lastMessageAt === new Date(Date.parse(m.receivedAt) + 2000).toISOString(),
      ),
    ).toBe(true);
    await withTenant(f.tenantId, async (tx) => {
      const row = (
        await tx.execute<{ id: string }>(
          sql`SELECT id FROM conversations WHERE channel_account_id = ${f.channelAccountId}`,
        )
      ).rows[0]!;
      await clearPreviewIfLast(tx, row.id, first);
      await applyConversation(tx, row.id, null);
    });
    expect((await events(f)).filter((e) => e.event_type === 'conversation.updated')).toHaveLength(
      4,
    );
  });
  it('commits one message and conversation event for three deliveries; payloads contain ids/codes only', async () => {
    const f = await h.fixture();
    const m = message(f);
    for (let i = 0; i < 3; i++) await f.fake.inject(m);
    const o = h.consume(f);
    await h.drained(f, o, 3);
    expect((await snapshot(f)).messages).toHaveLength(1);
    const outbox = await events(f);
    expect(outbox.filter((e) => e.event_type === 'message.received')).toHaveLength(1);
    expect(outbox.filter((e) => e.event_type === 'conversation.updated')).toHaveLength(1);
    for (const secret of [m.text!, m.senderName!, m.senderUid!, m.threadId]) {
      expect(JSON.stringify(outbox)).not.toContain(secret);
      expect(h.logs.join('')).not.toContain(secret);
    }
    // Forged header scope passes payload/header comparison but fails account lookup under RLS.
    const b = await h.fixture();
    await f.streams.appendEvent(
      { ...f, tenantId: b.tenantId },
      { ...m, tenantId: b.tenantId },
      null,
    );
    await vi.waitFor(async () => expect(await h.redis.xlen(f.streams.deadLetterKey)).toBe(1));
    expect((await snapshot(f)).messages).toHaveLength(1);
    expect((await snapshot(b)).messages).toHaveLength(0);
    const dead = JSON.stringify(await h.redis.xrange(f.streams.deadLetterKey, '-', '+'));
    expect(dead).toContain('account_not_found');
    expect(dead).not.toContain(m.text!);
    await withTenant(b.tenantId, async (tx) => {
      expect(
        (
          await tx.execute(
            sql`SELECT id FROM channel_events_raw WHERE channel_account_id = ${f.channelAccountId}`,
          )
        ).rows,
      ).toHaveLength(0);
      expect(
        (
          await tx.execute(
            sql`SELECT id FROM messages WHERE channel_account_id = ${f.channelAccountId}`,
          )
        ).rows,
      ).toHaveLength(0);
    });
  });
  it.each(['webchat', 'chat.photo'])(
    'suppresses notifications and media for pre-recalled %s',
    async (msgType) => {
      const f = await h.fixture();
      const m = message(f, {
        msgType,
        attachment: {
          href: 'https://cdn.example.vn/recalled',
          thumb: null,
          description: null,
          params: null,
        },
      });
      await withTenant(f.tenantId, (tx) =>
        tx.execute(sql`INSERT INTO message_keys
      (id, tenant_id, channel_account_id, kind, key, pending_recall_at)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${f.channelAccountId}, 'zalo_msg_id', ${m.externalEventId}, ${m.receivedAt})`),
      );
      await f.fake.inject(m);
      await f.fake.inject(m);
      const o = h.consume(f);
      await h.drained(f, o, 2);
      const data = await snapshot(f);
      expect(data.messages).toHaveLength(1);
      expect(data.attachments).toHaveLength(0);
      expect(
        (await events(f)).filter(
          (e) => e.event_type === 'message.received' || e.event_type === 'queue.job',
        ),
      ).toHaveLength(0);
      await withTenant(f.tenantId, async (tx) => {
        const rows = (
          await tx.execute<{ recalled_at: string }>(
            sql`SELECT recalled_at FROM messages WHERE channel_account_id = ${f.channelAccountId}`,
          )
        ).rows;
        expect(Date.parse(rows[0]!.recalled_at)).toBe(Date.parse(m.receivedAt));
      });
    },
  );
  it('rolls back all events and media jobs with the message, then retries atomically', async () => {
    const f = await h.fixture();
    await f.fake.inject(
      message(f, {
        msgType: 'chat.photo',
        attachment: {
          href: 'https://cdn.example.vn/photo',
          thumb: null,
          description: null,
          params: null,
        },
      }),
    );
    let allow = false;
    const o = h.consume(f, {
      message: async (...args) => {
        await messageHandler(...args);
        if (!allow) throw Object.assign(new Error('SIMULATED_DEATH'), { code: 'SIMULATED_DEATH' });
      },
    });
    await vi.waitFor(() => expect(o).toContain('retry'));
    expect(await events(f)).toHaveLength(0);
    await withTenant(f.tenantId, async (tx) => {
      const rows = (
        await tx.execute(sql`SELECT id FROM outbox_events
        WHERE tenant_id = ${f.tenantId} AND event_type IN
          ('message.received', 'conversation.updated', 'queue.job')`)
      ).rows;
      expect(rows).toHaveLength(0);
    });
    expect(await snapshot(f)).toEqual({ messages: [], attachments: [] });
    allow = true;
    await h.drained(f, o, 1);
    expect((await events(f)).map((e) => e.event_type).sort()).toEqual([
      'conversation.updated',
      'message.received',
      'queue.job',
    ]);
  });
  it.each([
    ['https://cdn.example.vn/photo', 'pending'],
    ['https://127.0.0.1/photo', 'failed'],
    ['https://localhost/photo', 'failed'],
  ] as const)('validates media href %s', async (href, status) => {
    const f = await h.fixture();
    const m = message(f, {
      msgType: 'chat.photo',
      attachment: { href, thumb: null, description: null, params: null },
    });
    await f.fake.inject(m);
    const o = h.consume(f);
    await h.drained(f, o, 1);
    const data = await snapshot(f);
    expect(data.attachments).toEqual([
      {
        status,
        source_url: status === 'pending' ? href : null,
        error_code: status === 'pending' ? null : 'invalid_source',
      },
    ]);
    const outbox = await events(f);
    const jobs = outbox.filter((e) => e.event_type === 'queue.job');
    expect(jobs).toHaveLength(status === 'pending' ? 1 : 0);
    if (status === 'pending')
      expect(jobs[0]?.payload).toMatchObject({
        type: 'media.download',
        version: 1,
        data: { messageId: data.messages[0]?.id },
      });
    for (const secret of [href, m.text!, m.senderName!, m.senderUid!]) {
      expect(JSON.stringify(outbox)).not.toContain(secret);
      expect(h.logs.join('')).not.toContain(secret);
    }
  });
});

// S3-15a (US-PUSH-03, brainstorm §3.1, invariant 4): `message.received.live` mirrors the gateway's
// delivery flag; anything but an explicit `live` is false; dedupe and recall suppression unchanged.
describe('message.received live flag', () => {
  const received = async (f: IngestFixture) =>
    (await events(f)).filter((e) => e.event_type === 'message.received');

  it.each([
    ['live', true],
    ['history', false],
  ] as const)('a customer message delivered %s → live %s', async (delivery, live) => {
    const f = await h.fixture();
    await f.fake.inject(message(f, { delivery }));
    const o = h.consume(f);
    await h.drained(f, o, 1);
    const outbox = await received(f);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.payload.live).toBe(live);
  });

  it('a stream entry written before the field existed → live false', async () => {
    const f = await h.fixture();
    const legacy: Record<string, unknown> = { ...message(f) };
    delete legacy.delivery;
    await f.streams.appendEventJson(f, 'message', legacy);
    const o = h.consume(f);
    await h.drained(f, o, 1);
    const outbox = await received(f);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.payload.live).toBe(false);
  });

  it.each([
    ['history', 'live'],
    ['live', 'history'],
  ] as const)('one zalo_msg_id delivered %s then %s: one row, one event', async (a, b) => {
    const f = await h.fixture();
    const m = message(f, { delivery: a });
    await f.fake.inject(m);
    await f.fake.inject({ ...m, delivery: b });
    const o = h.consume(f);
    await h.drained(f, o, 2);
    expect((await snapshot(f)).messages).toHaveLength(1);
    const outbox = await received(f);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.payload.live).toBe(a === 'live');
  });

  it('a live message recalled before it arrived writes no event', async () => {
    const f = await h.fixture();
    const m = message(f, { delivery: 'live' });
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO message_keys
      (id, tenant_id, channel_account_id, kind, key, pending_recall_at)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${f.channelAccountId}, 'zalo_msg_id', ${m.externalEventId}, ${m.receivedAt})`),
    );
    await f.fake.inject(m);
    const o = h.consume(f);
    await h.drained(f, o, 1);
    expect((await snapshot(f)).messages).toHaveLength(1);
    expect(await received(f)).toHaveLength(0);
  });

  it('an older outbox payload without live parses as live false', () => {
    const old = {
      conversationId: uuidv7(),
      messageId: uuidv7(),
      sentAt: new Date().toISOString(),
      direction: 'inbound',
      origin: 'customer',
      contentKind: 'text',
    };
    expect(messageReceivedEventSchema.parse(old)).toEqual({ ...old, live: false });
  });
});
