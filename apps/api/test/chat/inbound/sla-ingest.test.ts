// S3-16b; US-INB-14/15; brainstorm §3.2-3.3; CLAUDE.md invariants 1, 4, 7, 10: the waiting mark,
// the response events and the sla.check job written by the real ingest (stream consumer, Compose
// Postgres and Redis, FakeChannel), in the message's own transaction. Fresh tenant per test.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { InboundMessage } from '@spamkt/shared';
import { recallHandler } from '../../../src/modules/chat/inbound/recall.js';
import { slaJobId } from '../../../src/modules/chat/sla/sla.repository.js';
import { updateTenantProfile } from '../../../src/modules/tenant/tenant.repository.js';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import { harness, type IngestFixture, message } from '../../support/core-ingest.js';

const h = harness();
afterEach(async () => {
  await h.stop();
});
afterAll(async () => {
  try {
    await h.cleanup();
  } finally {
    await closeDatabase();
  }
});

const iso = (column: string) =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** Conversations, sla.check jobs and response events of the fixture's account. */
async function sla(f: IngestFixture) {
  return withTenant(f.tenantId, async (tx) => {
    const mine = sql`SELECT id FROM conversations WHERE channel_account_id = ${f.channelAccountId}`;
    const conversations = await tx.execute<{
      id: string;
      threadId: string;
      awaiting: string | null;
      notified: string | null;
    }>(sql`SELECT id::text AS "id", thread_id AS "threadId",
        ${iso('awaiting_reply_since')} AS "awaiting", ${iso('sla_notified_since')} AS "notified"
      FROM conversations WHERE channel_account_id = ${f.channelAccountId} ORDER BY id`);
    const jobs = await tx.execute<{ id: string; payload: Record<string, unknown> }>(sql`SELECT
        id::text AS "id", payload FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'sla.check'
        AND (payload->'data'->>'conversationId')::uuid IN (${mine}) ORDER BY id`);
    const responses = await tx.execute<Record<string, unknown>>(sql`SELECT
        conversation_id::text AS "conversationId", origin, responder_user_id AS "responder",
        ${iso('inbound_at')} AS "inboundAt", ${iso('responded_at')} AS "respondedAt",
        response_seconds AS "seconds"
      FROM conversation_response_events WHERE conversation_id IN (${mine}) ORDER BY inbound_at`);
    const sent = await tx.execute<{ zaloMsgId: string; sentAt: string }>(sql`SELECT
        zalo_msg_id AS "zaloMsgId", ${iso('sent_at')} AS "sentAt"
      FROM messages WHERE channel_account_id = ${f.channelAccountId}`);
    return {
      conversations: conversations.rows,
      jobs: jobs.rows,
      responses: responses.rows,
      sentAt: (m: InboundMessage) =>
        sent.rows.find((r) => r.zaloMsgId === m.externalEventId)!.sentAt,
    };
  });
}

/** Ingests each message in turn, waiting for its ack (the harness appends no raw record). */
async function ingest(f: IngestFixture, outcomes: string[], ...items: InboundMessage[]) {
  for (const item of items) {
    await f.fake.inject(item);
    await h.drained(f, outcomes, outcomes.filter((o) => o === 'ack').length + 1);
  }
}

describe('SLA waiting mark on ingest (S3-16b)', () => {
  it('a live customer message sets the mark and one sla.check job; more do not', async () => {
    const f = await h.fixture();
    const outcomes = h.consume(f);
    const threadId = `uid-${uuidv7()}`;
    const first = message(f, { threadId, delivery: 'live', ts: ago(120_000) });
    await ingest(f, outcomes, first);
    const one = await sla(f);
    const [conversation] = one.conversations;
    expect(conversation).toMatchObject({ awaiting: one.sentAt(first), notified: null });
    expect(one.jobs).toHaveLength(1);
    expect(one.jobs[0]!.id).toBe(slaJobId(conversation!.id, conversation!.awaiting!));
    expect(one.jobs[0]!.payload).toMatchObject({
      tenantId: f.tenantId,
      type: 'sla.check',
      version: 1,
      data: { conversationId: conversation!.id },
    });
    expect(Object.keys(one.jobs[0]!.payload.data as object)).toEqual(['conversationId']);
    // A second customer message of the same wait: the mark stays, no second job.
    await ingest(f, outcomes, message(f, { threadId, delivery: 'live', ts: ago(60_000) }));
    const two = await sla(f);
    expect(two.conversations).toEqual(one.conversations);
    expect(two.jobs).toEqual(one.jobs);
    // The same provider message again (dedupe): nothing more.
    await ingest(f, outcomes, first);
    const three = await sla(f);
    expect({ ...three, sentAt: null }).toEqual({ ...two, sentAt: null });
    expect(three.responses).toEqual([]);
  });

  it('a message from the spa phone answers: mark cleared, one other_device response', async () => {
    const f = await h.fixture();
    const outcomes = h.consume(f);
    const threadId = `uid-${uuidv7()}`;
    const asked = message(f, { threadId, delivery: 'live', ts: ago(120_000) });
    const answer = message(f, {
      threadId,
      origin: 'other_device',
      direction: 'outbound',
      delivery: 'live',
      ts: ago(30_000),
    });
    await ingest(f, outcomes, asked, answer);
    const state = await sla(f);
    expect(state.conversations[0]).toMatchObject({ awaiting: null, notified: null });
    expect(state.responses).toEqual([
      {
        conversationId: state.conversations[0]!.id,
        origin: 'other_device',
        responder: null,
        inboundAt: state.sentAt(asked),
        respondedAt: state.sentAt(answer),
        seconds: Math.floor((Date.parse(answer.ts!) - Date.parse(asked.ts!)) / 1000),
      },
    ]);
    expect(state.jobs).toHaveLength(1);
  });

  it('catch-up beyond the threshold: marked and notified, no job; within it: a job', async () => {
    const f = await h.fixture();
    const outcomes = h.consume(f);
    const old = message(f, { delivery: 'history', ts: ago(3_600_000) });
    const recent = message(f, { delivery: 'history', ts: ago(120_000) });
    await ingest(f, outcomes, old, recent);
    const state = await sla(f);
    const byThread = (m: InboundMessage) =>
      state.conversations.find((c) => c.threadId === m.threadId)!;
    expect(byThread(old)).toMatchObject({
      awaiting: state.sentAt(old),
      notified: state.sentAt(old),
    });
    expect(byThread(recent)).toMatchObject({ awaiting: state.sentAt(recent), notified: null });
    expect(state.jobs.map((j) => j.id)).toEqual([
      slaJobId(byThread(recent).id, state.sentAt(recent)),
    ]);
  });

  it('a group thread gets no mark and no job', async () => {
    const f = await h.fixture();
    const outcomes = h.consume(f);
    await ingest(
      f,
      outcomes,
      message(f, { threadType: 'group', threadId: `grp-${uuidv7()}`, delivery: 'live' }),
    );
    const state = await sla(f);
    expect(state.conversations).toHaveLength(1);
    expect(state.conversations[0]).toMatchObject({ awaiting: null, notified: null });
    expect(state.jobs).toEqual([]);
  });

  it('SLA off (slaMinutes null): the mark is still set, no job', async () => {
    const f = await h.fixture();
    await withTenant(f.tenantId, (tx) => updateTenantProfile(tx, f.tenantId, { slaMinutes: null }));
    const outcomes = h.consume(f);
    const asked = message(f, { delivery: 'live', ts: ago(60_000) });
    await ingest(f, outcomes, asked);
    const state = await sla(f);
    expect(state.conversations[0]).toMatchObject({ awaiting: state.sentAt(asked), notified: null });
    expect(state.jobs).toEqual([]);
  });

  it('a late customer message older than a newer reply leaves no mark', async () => {
    const f = await h.fixture();
    const outcomes = h.consume(f);
    const threadId = `uid-${uuidv7()}`;
    const reply = message(f, {
      threadId,
      origin: 'other_device',
      direction: 'outbound',
      delivery: 'live',
      ts: ago(60_000),
    });
    const late = message(f, { threadId, delivery: 'history', ts: ago(120_000) });
    await ingest(f, outcomes, reply, late);
    const state = await sla(f);
    expect(state.conversations[0]).toMatchObject({ awaiting: null, notified: null });
    expect(state.jobs).toEqual([]);
    expect(state.responses).toEqual([]);
  });

  // Review #694 (2): a late customer message older than "done" does not reopen the conversation
  // (status stays done), so it starts no wait.
  it('a late customer message older than "done" leaves no mark and no job', async () => {
    const f = await h.fixture();
    const outcomes = h.consume(f);
    const threadId = `uid-${uuidv7()}`;
    await ingest(f, outcomes, message(f, { threadId, delivery: 'live', ts: ago(120_000) }));
    const before = await sla(f);
    const doneAt = ago(60_000);
    // As markDone writes it ("Xong" at doneAt).
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`UPDATE conversations SET status = 'done', awaiting_reply_since = NULL,
          status_at = ${doneAt}::timestamptz WHERE id = ${before.conversations[0]!.id}`),
    );
    const late = new Date(Date.parse(doneAt) - 1000).toISOString();
    await ingest(f, outcomes, message(f, { threadId, delivery: 'history', ts: late }));
    const state = await sla(f);
    expect(state.conversations[0]).toMatchObject({ awaiting: null, notified: null });
    expect(state.jobs).toEqual(before.jobs);
    const status = await withTenant(f.tenantId, (tx) =>
      tx.execute<{ status: string }>(sql`SELECT status FROM conversations
        WHERE id = ${before.conversations[0]!.id}`),
    );
    expect(status.rows).toEqual([{ status: 'done' }]);
  });

  // Review #694 (3): a customer message recalled before it arrived starts no wait.
  it('a customer message whose recall arrived first leaves no mark and no job', async () => {
    const f = await h.fixture();
    const outcomes = h.consume(f, { recall: recallHandler });
    const m = message(f, { delivery: 'live', ts: ago(60_000) });
    await f.fake.inject({
      type: 'recall',
      tenantId: f.tenantId,
      channelAccountId: f.channelAccountId,
      externalEventId: uuidv7(),
      recalledMsgId: m.externalEventId,
      threadType: m.threadType,
      threadId: m.threadId,
      senderUid: m.senderUid,
      ts: m.ts,
      receivedAt: m.receivedAt,
    });
    await h.drained(f, outcomes, 1);
    await ingest(f, outcomes, m);
    const state = await sla(f);
    expect(state.conversations).toHaveLength(1);
    expect(state.conversations[0]).toMatchObject({ awaiting: null, notified: null });
    expect(state.jobs).toEqual([]);
  });
});
