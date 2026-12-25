// S7-10a: real PostgreSQL/RLS and Redis; attribution is independent of the ingest commit.
import { readdir, readFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { createLogger, LOG } from '@spamkt/logger';
import { campaignTickSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  createMessageReceivedReplySubscription,
  messageReceivedReplySubscription,
} from '../../src/modules/campaign/campaign-reply.consumer.js';
import {
  attributeInboundMessage,
  reconcileReplies,
} from '../../src/modules/campaign/campaign-reply.repository.js';
import {
  createCampaignDispatchHandlers,
  FEED_FULL_RETRY_MS,
  FEED_TICK_MS,
} from '../../src/modules/campaign/campaign-dispatch.job.js';
import { prepareCampaignSend } from '../../src/modules/campaign/campaign-send.repository.js';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import {
  CHAT_EVENT_VERSION,
  MESSAGE_RECEIVED_EVENT,
  messageReceivedEventSchema,
} from '../../src/modules/chat/chat-events.js';
import { withTenant, type Tx } from '../../src/platform/db/index.js';
import { EventSubscriber, type SubscriberReport } from '../../src/platform/outbox/subscriber.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_SUBSCRIPTIONS } from '../../src/platform/queue/worker.module.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { connection, harness, message } from '../support/core-ingest.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now() - 2 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
type Target = { tenant: string; branch: string; account: string; actor: string };
type Person = { customer: string; conversation: string };
type MessageData = ReturnType<typeof messageReceivedEventSchema.parse>;
type Campaign = { id: string; target: Target; broadcast: boolean };
let w: Awaited<ReturnType<typeof transitionWorld>>;
let foreign: Target;
const target = (): Target => ({
  tenant: w.tenant,
  branch: w.A,
  account: w.accA,
  actor: w.actors.owner.userId,
});
const run = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(w.tenant, fn);

function captureWarnings() {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk.toString());
      done();
    },
  });
  return {
    logger: createLogger('warn', destination),
    entries: () =>
      chunks
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function expectReconcileWarning(entry: Record<string, unknown> | undefined) {
  expect(entry).toMatchObject({
    level: 'warn',
    msg: LOG.requestFailed,
    code: 'CAMPAIGN_REPLY_RECONCILE_FAILED',
    count: 1,
  });
  expect(Object.keys(entry!).sort()).toEqual(['code', 'count', 'level', 'msg', 'service', 'time']);
}

beforeAll(async () => {
  w = await transitionWorld();
  foreign = await withTenant(w.otherTenant, async (tx) => {
    const { rows } = await tx.execute<Target>(sql`SELECT
      current_setting('app.tenant_id') AS tenant, id::text AS account, branch_id::text AS branch,
      ${w.actors.foreign.userId}::text AS actor FROM channel_accounts ORDER BY id LIMIT 1`);
    return rows[0]!;
  });
}, 60_000);
afterAll(async () => {
  await w?.close();
});
beforeEach(async () => {
  // Keep each bounded tenant-wide reconciliation independent of earlier test cases.
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
    pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
  await w.exec(`UPDATE campaign_recipients SET status = 'skipped', reason_code = 'campaign_cancelled',
    decided_at = now() WHERE status IN ('pending', 'queued') AND message_id IS NULL`);
  await w.exec(`UPDATE campaign_recipients SET message_sent_at = message_sent_at - interval '30 days'
    WHERE message_sent_at IS NOT NULL`);
});

async function campaign(t = target(), broadcast = false): Promise<Campaign> {
  const id = uuidv7();
  await asOwnerTenant(t.tenant, (client) =>
    client.query(
      `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
         segment_id, template, trigger, steps, starts_at, ends_at, created_by, filter_snapshot,
         filter_version, rules_snapshot, approved_by, approved_at)
       VALUES ($1, $2, $3, $4, $5, 'Reply attribution', 'running', $6, $7, $8::jsonb, $9::jsonb,
         $10::timestamptz, $11::timestamptz, $12, '{}'::jsonb, 1, $13::jsonb, $12, $10::timestamptz)`,
      [
        id,
        t.tenant,
        t.branch,
        t.account,
        broadcast ? 'broadcast' : 'drip',
        broadcast ? w.segA : null,
        broadcast ? 'Campaign message' : null,
        broadcast ? null : JSON.stringify({ type: 'new_customer', delayMinutes: 60 }),
        broadcast
          ? null
          : JSON.stringify([
              { delayDays: 0, template: 'Campaign message' },
              { delayDays: 1, template: 'Follow up' },
            ]),
        iso(NOW - 5 * DAY),
        broadcast ? null : iso(NOW + 30 * DAY),
        t.actor,
        JSON.stringify({
          sendWindowStart: '00:00',
          sendWindowEnd: '23:59',
          maxPerCustomer7d: 2,
          autoPauseErrorPct: 10,
        }),
      ],
    ),
  );
  return { id, target: t, broadcast };
}

async function person(t = target(), group = false): Promise<Person> {
  const customer = uuidv7();
  const conversation = uuidv7();
  await asOwnerTenant(t.tenant, async (client) => {
    await client.query(
      `INSERT INTO customers (id, tenant_id, source, full_name, created_at)
       VALUES ($1, $2, 'manual', 'Reply customer', $3::timestamptz)`,
      [customer, t.tenant, iso(NOW - 4 * DAY)],
    );
    await client.query(
      `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
         thread_type, thread_id, status, status_at, last_message_at, last_message_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'done', $8::timestamptz, $8::timestamptz, gen_random_uuid())`,
      [
        conversation,
        t.tenant,
        t.branch,
        t.account,
        group ? null : customer,
        group ? 'group' : 'user',
        `reply-${conversation}`,
        iso(NOW - 4 * DAY),
      ],
    );
  });
  return { customer, conversation };
}

async function storedMessage(
  p: Person,
  at: number,
  options: {
    target?: Target;
    origin?: MessageData['origin'];
    text?: string;
    recalled?: boolean;
    contentKind?: 'text' | 'photo';
  } = {},
): Promise<MessageData> {
  const t = options.target ?? target();
  const id = uuidv7();
  const origin = options.origin ?? 'customer';
  const provider = origin === 'customer' || origin === 'other_device';
  await asOwnerTenant(t.tenant, (client) =>
    client.query(
      `INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
         direction, origin, msg_type, content_kind, text, zalo_msg_id, external_message_id,
         send_status, sent_by_user_id, received_at, recalled_at)
       VALUES ($1, $2, $3::timestamptz, $4, $5, $6, $7, 'webchat', $8, $9, $10, $11,
         $12, $13, $3::timestamptz, CASE WHEN $14 THEN $3::timestamptz END)`,
      [
        id,
        t.tenant,
        iso(at),
        p.conversation,
        t.account,
        origin === 'customer' ? 'inbound' : 'outbound',
        origin,
        options.contentKind ?? 'text',
        options.text ?? 'Thank you',
        provider ? uuidv7() : null,
        provider ? null : uuidv7(),
        provider ? null : 'sent',
        origin === 'staff' ? t.actor : null,
        options.recalled ?? false,
      ],
    ),
  );
  return messageReceivedEventSchema.parse({
    messageId: id,
    conversationId: p.conversation,
    sentAt: iso(at),
    direction: origin === 'customer' ? 'inbound' : 'outbound',
    origin,
    contentKind: options.contentKind ?? 'text',
  });
}

async function recipient(
  c: Campaign,
  p: Person,
  options: {
    status?: 'sent' | 'queued' | 'pending' | 'skipped' | 'failed';
    at?: number;
    noMessage?: boolean;
    enrollment?: string;
    step?: number;
  } = {},
) {
  const t = c.target;
  const id = uuidv7();
  const enrollment = c.broadcast ? null : (options.enrollment ?? uuidv7());
  const status = options.status ?? 'sent';
  const at = options.at ?? NOW;
  const hasMessage = !options.noMessage && (status === 'sent' || status === 'failed');
  const sent = hasMessage ? await storedMessage(p, at, { target: t, origin: 'campaign' }) : null;
  await asOwnerTenant(t.tenant, async (client) => {
    if (enrollment !== null && options.enrollment === undefined)
      await client.query(
        `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id, source_key,
           trigger_type, anchor_at, status, current_step)
         VALUES ($1, $2, $3, $4, 'customer', 'new_customer', $5::timestamptz, 'active', 1)`,
        [enrollment, t.tenant, c.id, p.customer, iso(at)],
      );
    await client.query(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, status, enrollment_id, step_no, due_at, queued_at, reason_code,
         message_id, message_sent_at, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz,
         CASE WHEN $7 IN ('queued', 'sent', 'failed') THEN $11::timestamptz END, $12, $13,
         $14::timestamptz, CASE WHEN $7 IN ('sent', 'failed', 'skipped') THEN $11::timestamptz END)`,
      [
        id,
        t.tenant,
        c.id,
        t.account,
        p.customer,
        p.conversation,
        status,
        enrollment,
        options.step ?? 1,
        c.broadcast ? null : iso(at),
        iso(at),
        status === 'failed' ? 'temporary' : status === 'skipped' ? 'opted_out' : null,
        sent?.messageId ?? null,
        sent?.sentAt ?? null,
      ],
    );
  });
  return { id, enrollment };
}

const deliver = (data: MessageData, tenantId = w.tenant, eventId = uuidv7()) =>
  createMessageReceivedReplySubscription().handle({ tenantId, eventId, data });
const attribute = (data: MessageData) => run((tx) => attributeInboundMessage(tx, data));
async function state(id: string, tenant = w.tenant) {
  return withTenant(tenant, async (tx) => {
    const { rows } = await tx.execute<{
      repliedAt: number | null;
      updatedAt: string;
      revision: string;
    }>(sql`SELECT (extract(epoch FROM replied_at) * 1000)::float8 AS "repliedAt",
      updated_at::text AS "updatedAt", xmin::text AS revision
      FROM campaign_recipients WHERE id = ${id}::uuid`);
    return rows[0]!;
  });
}

it('registers the shared versioned message.received schema in the worker subscriber', () => {
  expect(messageReceivedReplySubscription.type).toBe(MESSAGE_RECEIVED_EVENT);
  expect(messageReceivedReplySubscription.version).toBe(CHAT_EVENT_VERSION);
  expect(messageReceivedReplySubscription.schema).toBe(messageReceivedEventSchema);
  expect(WORKER_SUBSCRIPTIONS).toContain(messageReceivedReplySubscription);
});

it.each([
  { delay: HOUR, attributed: true },
  { delay: 72 * HOUR, attributed: true },
  { delay: 72 * HOUR + 1, attributed: false },
])('attributes a customer reply at +$delay ms: $attributed', async ({ delay, attributed }) => {
  const c = await campaign();
  const p = await person();
  const r = await recipient(c, p);
  const data = await storedMessage(p, NOW + delay);
  await deliver(data);
  expect((await state(r.id)).repliedAt).toBe(attributed ? NOW + delay : null);
});

it.each([
  { name: 'opt-out keyword', text: 'STOP' },
  { name: 'outbound staff message', origin: 'staff' as const },
  { name: 'other-device origin', origin: 'other_device' as const },
  { name: 'recalled message', recalled: true },
  { name: 'group conversation', group: true },
  { name: 'skipped recipient', status: 'skipped' as const },
  { name: 'failed recipient', status: 'failed' as const },
  { name: 'reply before send', delay: -1 },
  { name: 'reply at send', delay: 0 },
  { name: 'recipient without a sent timestamp', noMessage: true },
])('ignores $name in both the consumer and repository', async (options) => {
  const c = await campaign();
  const p = await person(target(), options.group);
  const r = await recipient(c, p, options);
  const data = await storedMessage(p, NOW + (options.delay ?? HOUR), options);
  await deliver(data);
  expect(await attribute(data)).toBe('none');
  expect((await state(r.id)).repliedAt).toBeNull();
});

it('uses the stored message identity and conversation, and attributes non-text replies', async () => {
  const c = await campaign();
  const p = await person();
  const r = await recipient(c, p);
  const other = await person();
  const data = await storedMessage(other, NOW + HOUR);
  await deliver({ ...data, conversationId: p.conversation });
  expect((await state(r.id)).repliedAt).toBeNull();
  const photo = await storedMessage(p, NOW + HOUR, { contentKind: 'photo', text: 'STOP' });
  expect(await attribute({ ...photo, messageId: uuidv7() })).toBe('none');
  expect(await attribute({ ...photo, sentAt: iso(NOW + HOUR + 1) })).toBe('none');
  await deliver(photo);
  expect((await state(r.id)).repliedAt).toBe(NOW + HOUR);
});

it('rejects non-customer or non-inbound events before opening a tenant transaction', async () => {
  const c = await campaign();
  const p = await person();
  const r = await recipient(c, p);
  const data = await storedMessage(p, NOW + HOUR);
  await expect(deliver({ ...data, direction: 'outbound' }, 'invalid')).resolves.toBeUndefined();
  await expect(deliver({ ...data, origin: 'system' }, 'invalid')).resolves.toBeUndefined();
  expect((await state(r.id)).repliedAt).toBeNull();
});

it('deduplicates deliveries and keeps the earliest reply with one progress event and unchanged updated_at', async () => {
  const c = await campaign();
  const p = await person();
  const r = await recipient(c, p);
  const later = await storedMessage(p, NOW + 2 * HOUR);
  const earlier = await storedMessage(p, NOW + HOUR);
  const before = await state(r.id);
  const outboxCount = () =>
    run(
      async (tx) =>
        (await tx.execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM outbox_events`))
          .rows[0]!.count,
    );
  const count = await outboxCount();
  const outbox = () =>
    run(
      async (tx) =>
        (
          await tx.execute(sql`SELECT payload FROM outbox_events
        WHERE event_type = 'campaign.progress' AND payload->>'campaignId' = ${c.id}`)
        ).rows,
    );
  expect(await outbox()).toEqual([]);
  const eventId = uuidv7();
  await deliver(later, w.tenant, eventId);
  const first = await state(r.id);
  await deliver(later, w.tenant, eventId);
  expect(await state(r.id)).toEqual(first);
  await deliver(earlier);
  expect(await state(r.id)).toMatchObject({ repliedAt: NOW + HOUR, updatedAt: before.updatedAt });
  await deliver(later);
  expect((await state(r.id)).repliedAt).toBe(NOW + HOUR);
  expect(await outbox()).toEqual([{ payload: { campaignId: c.id } }]);
  expect(await outboxCount()).toBe(count + 1);
});

it.each([false, true])(
  'attributes across two campaigns with reversed delivery = %s',
  async (reverse) => {
    const a = await campaign();
    const b = await campaign();
    const p = await person();
    const ra = await recipient(a, p, { at: NOW });
    const rb = await recipient(b, p, { at: NOW + HOUR });
    const early = await storedMessage(p, NOW + HOUR / 2);
    const late = await storedMessage(p, NOW + 1.5 * HOUR);
    for (const data of reverse ? [late, early] : [early, late]) await deliver(data);
    expect((await state(ra.id)).repliedAt).toBe(NOW + HOUR / 2);
    expect((await state(rb.id)).repliedAt).toBe(NOW + 1.5 * HOUR);
  },
);

it('keeps ingested and deduplicated messages committed when the pub/sub handler fails', async () => {
  const h = harness();
  let subscriber: EventSubscriber | undefined;
  try {
    const f = await h.fixture();
    const replySubscription = createMessageReceivedReplySubscription();
    const reports: Parameters<SubscriberReport>[0][] = [];
    subscriber = new EventSubscriber(
      new Redis(connection),
      [
        {
          ...replySubscription,
          handle: ({ eventId, data }) =>
            replySubscription.handle({
              eventId,
              tenantId: 'invalid',
              data: messageReceivedEventSchema.parse(data),
            }),
        },
      ],
      (code) => reports.push(code),
    );
    await subscriber.start();
    const outcomes = h.consume(f);
    const incoming = message(f);
    await f.fake.inject(incoming);
    await f.fake.inject(incoming);
    await h.drained(f, outcomes, 2);
    const events = await withTenant(
      f.tenantId,
      async (tx) =>
        (
          await tx.execute<{ id: string; payload: unknown }>(sql`SELECT id::text AS id, payload
          FROM outbox_events WHERE event_type = 'message.received'`)
        ).rows,
    );
    expect(events).toHaveLength(1);
    const event = events[0]!;
    await h.redis.publish(
      `t:${f.tenantId}:${MESSAGE_RECEIVED_EVENT}`,
      JSON.stringify({
        eventId: event.id,
        tenantId: f.tenantId,
        type: MESSAGE_RECEIVED_EVENT,
        version: CHAT_EVENT_VERSION,
        data: event.payload,
      }),
    );
    await vi.waitFor(() => expect(reports).toEqual(['HANDLER_FAILED']));
    const data = messageReceivedEventSchema.parse(event.payload);
    const messages = await withTenant(
      f.tenantId,
      async (tx) =>
        (
          await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM messages
          WHERE channel_account_id = ${f.channelAccountId}::uuid`)
        ).rows,
    );
    expect(messages).toEqual([{ id: data.messageId }]);
  } finally {
    await subscriber?.close();
    await h.stop();
    await h.cleanup();
  }
});

it('keeps campaign imports out of every inbound chat source file', async () => {
  const directory = new URL('../../src/modules/chat/inbound/', import.meta.url);
  const files = (await readdir(directory)).filter((name) => name.endsWith('.ts'));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const source = await readFile(new URL(file, directory), 'utf8');
    expect(source, file).not.toMatch(/modules\/campaign|campaign-reply/);
  }
});

it('serializes attribution with prepareCampaignSend for the same customer over 20 races', async () => {
  const c = await campaign();
  const sendAt = Date.parse(`${iso(Date.now() + 7 * HOUR).slice(0, 10)}T10:00:00+07:00`);
  for (let round = 0; round < 20; round += 1) {
    const p = await person();
    const sent = await recipient(c, p, { at: sendAt - HOUR });
    const queued = await recipient(c, p, {
      status: 'queued',
      enrollment: sent.enrollment!,
      step: 2,
      at: sendAt,
    });
    const data = await storedMessage(p, sendAt + 1);
    const before = await state(sent.id);
    const results = await Promise.allSettled([
      run(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
        return prepareCampaignSend(tx, {
          recipientId: queued.id,
          accountId: w.accA,
          now: sendAt,
          checkOnly: true,
        });
      }),
      deliver(data),
      deliver(data),
    ]);
    expect(
      results.filter((result) => result.status === 'rejected'),
      `round ${round}`,
    ).toEqual([]);
    const after = await state(sent.id);
    expect(after).toMatchObject({ repliedAt: sendAt + 1, updatedAt: before.updatedAt });
    await deliver(data);
    expect(await state(sent.id)).toEqual(after);
  }
}, 60_000);

it('reconciles a lost event once, including the earliest reply and the inclusive boundary', async () => {
  const c = await campaign();
  const p = await person();
  const r = await recipient(c, p);
  await storedMessage(p, NOW + 2 * HOUR);
  await storedMessage(p, NOW + HOUR);
  const edge = await person();
  const er = await recipient(c, edge);
  await storedMessage(edge, NOW + 72 * HOUR);
  const outside = await person();
  const or = await recipient(c, outside);
  await storedMessage(outside, NOW + 72 * HOUR + 1);
  const old = await person();
  const oldr = await recipient(c, old, { at: NOW - 4 * DAY });
  await storedMessage(old, NOW - 4 * DAY + HOUR);
  expect(await reconcileReplies(run)).toEqual({ attributed: 2, failed: 0 });
  expect((await state(r.id)).repliedAt).toBe(NOW + HOUR);
  expect((await state(er.id)).repliedAt).toBe(NOW + 72 * HOUR);
  expect((await state(or.id)).repliedAt).toBeNull();
  expect((await state(oldr.id)).repliedAt).toBeNull();
  expect(await reconcileReplies(run)).toEqual({ attributed: 0, failed: 0 });
});

it.each([1, 4])(
  'tries past %i STOP messages and stops at the first attributable reply',
  async (stops) => {
    const c = await campaign();
    const p = await person();
    const r = await recipient(c, p);
    for (let i = 1; i <= stops; i += 1) await storedMessage(p, NOW + i * 1_000, { text: 'STOP' });
    await storedMessage(p, NOW + HOUR);
    await storedMessage(p, NOW + 2 * HOUR);
    let calls = 0;
    const observedRun = <T>(fn: (tx: Tx) => Promise<T>) => {
      calls += 1;
      return run(fn);
    };
    // The page limit counts recipients, not the up-to-five inbound messages for each recipient.
    expect(await reconcileReplies(observedRun, 1)).toEqual({ attributed: 1, failed: 0 });
    expect(calls).toBe(stops + 2);
    expect((await state(r.id)).repliedAt).toBe(NOW + HOUR);
    expect(await reconcileReplies(run, 1)).toEqual({ attributed: 0, failed: 0 });
  },
);

it('bounds attempts to the five earliest inbound messages per recipient', async () => {
  const c = await campaign();
  const p = await person();
  const r = await recipient(c, p);
  for (let i = 1; i <= 5; i += 1) await storedMessage(p, NOW + i * 1_000, { text: 'STOP' });
  await storedMessage(p, NOW + HOUR);
  let calls = 0;
  const observedRun = <T>(fn: (tx: Tx) => Promise<T>) => {
    calls += 1;
    return run(fn);
  };
  expect(await reconcileReplies(observedRun, 1)).toEqual({ attributed: 0, failed: 0 });
  expect(calls).toBe(6);
  expect((await state(r.id)).repliedAt).toBeNull();
});

it('reconciles a fresh reply despite 101 older STOP-only recipients', async () => {
  const c = await campaign();
  for (let i = 0; i < 101; i += 1) {
    const p = await person();
    const at = NOW - HOUR - i * 1_000;
    await recipient(c, p, { at });
    await storedMessage(p, at + 1_000, { text: 'STOP' });
  }
  const fresh = await person();
  const r = await recipient(c, fresh, { at: NOW });
  await storedMessage(fresh, NOW + 1_000, { text: 'STOP' });
  await storedMessage(fresh, NOW + HOUR);
  expect(await reconcileReplies(run)).toEqual({ attributed: 1, failed: 0 });
  expect((await state(r.id)).repliedAt).toBe(NOW + HOUR);
  const stuck = await w.rows<{
    total: number;
    attributed: number;
  }>(sql`SELECT count(*)::int AS total,
    count(replied_at)::int AS attributed FROM campaign_recipients
    WHERE campaign_id = ${c.id}::uuid AND message_sent_at < ${iso(NOW)}::timestamptz`);
  expect(stuck).toEqual([{ total: 101, attributed: 0 }]);
}, 60_000);

it('bounds a reconciliation page to 100 of 150 candidates, newest send first', async () => {
  const c = await campaign();
  const ids: string[] = [];
  for (let i = 0; i < 150; i += 1) {
    const p = await person();
    const at = NOW - (150 - i) * 1_000;
    ids.push((await recipient(c, p, { at })).id);
    await storedMessage(p, at + HOUR);
  }
  expect(await reconcileReplies(run)).toEqual({ attributed: 100, failed: 0 });
  const attributed = await run(
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM campaign_recipients
        WHERE campaign_id = ${c.id}::uuid AND replied_at IS NOT NULL ORDER BY message_sent_at`)
      ).rows,
  );
  expect(attributed.map(({ id }) => id)).toEqual(ids.slice(-100));
  expect(await reconcileReplies(run)).toEqual({ attributed: 50, failed: 0 });
  expect(await reconcileReplies(run)).toEqual({ attributed: 0, failed: 0 });
}, 60_000);

it('rolls back one failing candidate and continues in separate tenant transactions', async () => {
  const warnings = captureWarnings();
  const c = await campaign();
  const ids: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const p = await person();
    ids.push((await recipient(c, p, { at: NOW + i })).id);
    await storedMessage(p, NOW + HOUR);
  }
  let calls = 0;
  const failingRun = <T>(fn: (tx: Tx) => Promise<T>) =>
    run(async (tx) => {
      calls += 1;
      // A real PostgreSQL failure on the first candidate, after the scan transaction committed.
      if (calls === 2) await tx.execute(sql`SELECT 1 / 0`);
      return fn(tx);
    });
  expect(await reconcileReplies(failingRun, 3, warnings.logger)).toEqual({
    attributed: 2,
    failed: 1,
  });
  expect(calls).toBe(4);
  expect((await state(ids[2]!)).repliedAt).toBeNull();
  for (const id of ids.slice(0, 2)) expect((await state(id)).repliedAt).toBe(NOW + HOUR);
  expect(warnings.entries()).toHaveLength(1);
  expectReconcileWarning(warnings.entries()[0]);
  expect(await reconcileReplies(run)).toEqual({ attributed: 1, failed: 0 });
});

it('warns on a failed attempt and tries the next message in a fresh transaction', async () => {
  const warnings = captureWarnings();
  const c = await campaign();
  const p = await person();
  const r = await recipient(c, p);
  await storedMessage(p, NOW + 1_000);
  await storedMessage(p, NOW + HOUR);
  let calls = 0;
  const failingRun = <T>(fn: (tx: Tx) => Promise<T>) =>
    run(async (tx) => {
      calls += 1;
      if (calls === 2) await tx.execute(sql`SELECT 1 / 0`);
      return fn(tx);
    });
  expect(await reconcileReplies(failingRun, 1, warnings.logger)).toEqual({
    attributed: 1,
    failed: 1,
  });
  expect(calls).toBe(3);
  expect((await state(r.id)).repliedAt).toBe(NOW + HOUR);
  expect(warnings.entries()).toHaveLength(1);
  expectReconcileWarning(warnings.entries()[0]);
});

it('cannot attribute a tenant B message from tenant A, even with a forged event conversation', async () => {
  const c = await campaign(foreign);
  const p = await person(foreign);
  const r = await recipient(c, p);
  const data = await storedMessage(p, NOW + HOUR, { target: foreign });
  const local = await person();
  await deliver({ ...data, conversationId: local.conversation }, w.tenant);
  expect(await attribute(data)).toBe('none');
  expect(await reconcileReplies(run)).toEqual({ attributed: 0, failed: 0 });
  expect((await state(r.id, foreign.tenant)).repliedAt).toBeNull();
  await deliver(data, foreign.tenant);
  expect((await state(r.id, foreign.tenant)).repliedAt).toBe(NOW + HOUR);
});

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
function jobContext() {
  return {
    tenantId: w.tenant,
    jobId: uuidv7(),
    inTenant: run,
    delay: async (ms: number) => {
      throw new Delayed(ms);
    },
    rateLimit: async () => {
      throw new Error('UNEXPECTED_RATE_LIMIT');
    },
  };
}

it('reconciles after the continuous tick scheduling transaction commits', async () => {
  const c = await campaign();
  const p = await person();
  const r = await recipient(c, p);
  await storedMessage(p, NOW + HOUR);
  const runner = createCampaignTickHandlers({ now: () => NOW })['campaign.tick']![1] as JobRunner;
  await runner.run({ campaignId: c.id, version: 1, slot: campaignTickSlot(NOW) }, jobContext());
  expect((await state(r.id)).repliedAt).toBe(NOW + HOUR);
});

it('keeps the next tick committed when the reply reconciliation scan fails', async () => {
  const warnings = captureWarnings();
  const c = await campaign();
  const runner = createCampaignTickHandlers({ now: () => NOW, logger: warnings.logger })[
    'campaign.tick'
  ]![1] as JobRunner;
  let calls = 0;
  await runner.run(
    { campaignId: c.id, version: 1, slot: campaignTickSlot(NOW) },
    {
      ...jobContext(),
      inTenant: <T>(fn: (tx: Tx) => Promise<T>) =>
        run(async (tx) => {
          calls += 1;
          if (calls === 2) await tx.execute(sql`SELECT 1 / 0`);
          return fn(tx);
        }),
    },
  );
  const jobs = await w.rows<{ type: string }>(sql`SELECT payload->>'type' AS type
    FROM outbox_events WHERE event_type = 'queue.job' AND payload->'data'->>'campaignId' = ${c.id}`);
  expect(jobs.map(({ type }) => type).sort()).toEqual(['campaign.dispatch', 'campaign.tick']);
  expect(warnings.entries()).toHaveLength(1);
  expectReconcileWarning(warnings.entries()[0]);
});

it('warns on a failed idle feeder reconciliation scan and still delays the feeder', async () => {
  const warnings = captureWarnings();
  const broadcast = await campaign(target(), true);
  await recipient(broadcast, await person(), { status: 'queued' });
  const localDay = iso(NOW + 7 * HOUR + 2 * DAY).slice(0, 10);
  const at = Date.parse(`${localDay}T10:00:00+07:00`);
  const runner = createCampaignDispatchHandlers({ now: () => at, logger: warnings.logger })[
    'campaign.dispatch'
  ]![1] as JobRunner;
  let calls = 0;
  await expect(
    runner.run(
      { campaignId: broadcast.id },
      {
        ...jobContext(),
        inTenant: <T>(fn: (tx: Tx) => Promise<T>) =>
          run(async (tx) => {
            calls += 1;
            if (calls === 3) await tx.execute(sql`SELECT 1 / 0`);
            return fn(tx);
          }),
      },
    ),
  ).rejects.toMatchObject({ ms: FEED_FULL_RETRY_MS });
  expect(calls).toBe(3);
  expect(warnings.entries()).toHaveLength(1);
  expectReconcileWarning(warnings.entries()[0]);
});

it('reconciles in an idle broadcast feeder but leaves a busy allocation tick alone', async () => {
  const c = await campaign();
  const p = await person();
  const r = await recipient(c, p);
  await storedMessage(p, NOW + HOUR);
  const broadcast = await campaign(target(), true);
  const pending = await person();
  await recipient(broadcast, pending, { status: 'pending' });
  // Match the dispatch fixtures: inside the send window and beyond earlier tests' account quotas.
  // queued_at still uses the real DB clock, so the newly allocated recipient stays fresh.
  const localDay = iso(Date.now() + 7 * HOUR + 2 * DAY).slice(0, 10);
  const at = Date.parse(`${localDay}T10:00:00+07:00`);
  const runner = createCampaignDispatchHandlers({ now: () => at })[
    'campaign.dispatch'
  ]![1] as JobRunner;
  const busyTick = runner.run({ campaignId: broadcast.id }, jobContext());
  await expect(busyTick).rejects.toBeInstanceOf(Delayed);
  await expect(busyTick).rejects.toMatchObject({ ms: FEED_TICK_MS });
  expect(
    await w.rows<{ status: string }>(sql`SELECT status FROM campaign_recipients
      WHERE campaign_id = ${broadcast.id}::uuid`),
  ).toEqual([{ status: 'queued' }]);
  expect((await state(r.id)).repliedAt).toBeNull();
  await expect(runner.run({ campaignId: broadcast.id }, jobContext())).rejects.toMatchObject({
    ms: FEED_FULL_RETRY_MS,
  });
  expect((await state(r.id)).repliedAt).toBe(NOW + HOUR);
});
