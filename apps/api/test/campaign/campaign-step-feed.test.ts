// S7-07b: the continuous campaign.dispatch feeder. Each step is a pending recipient tied to an
// enrollment; dispatch advances settled steps and feeds due steps without ever completing the
// continuous campaign. This is a real-Postgres test; queue jobs are asserted from the outbox.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  CONTINUOUS_MAX_DELAY_MS,
  createCampaignDispatchHandlers,
  FEED_FULL_RETRY_MS,
  FEED_TICK_MS,
} from '../../src/modules/campaign/campaign-dispatch.job.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});
beforeEach(async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
  await w.exec(`UPDATE campaign_recipients SET status = 'skipped', reason_code = 'campaign_cancelled',
      decided_at = now(), updated_at = now() WHERE status IN ('pending', 'queued') AND message_id IS NULL`);
});

const LOCAL_DAY = new Date(Date.now() + 7 * 3_600_000 + 2 * 86_400_000).toISOString().slice(0, 10);
const at = (hm: string) => Date.parse(`${LOCAL_DAY}T${hm}:00+07:00`);
const NOW = at('10:00');
const NIGHT = at('21:00');
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const CANARY = `S7-07b-${uuidv7()}`;

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}

async function run(
  campaignId: string,
  options: { now?: number; addedAt?: number; tenantId?: string; failAfter?: number } = {},
): Promise<number | null> {
  const now = options.now ?? NOW;
  const tenantId = options.tenantId ?? w.tenant;
  const handler = createCampaignDispatchHandlers({ now: () => now })['campaign.dispatch']?.[1];
  let calls = 0;
  try {
    await (handler as JobRunner).run(
      { campaignId },
      {
        tenantId,
        jobId: uuidv7(),
        addedAt: options.addedAt ?? NOW,
        inTenant: (fn) => {
          calls += 1;
          if (options.failAfter !== undefined && calls > options.failAfter)
            return Promise.reject(new Error('TEST_CRASH'));
          return withTenant(tenantId, fn);
        },
        delay: async (ms) => {
          throw new Delayed(ms);
        },
        rateLimit: async () => {
          throw new Error('UNEXPECTED_RATE_LIMIT');
        },
      },
    );
  } catch (error) {
    if (error instanceof Delayed) return error.ms;
    throw error;
  }
  return null;
}

async function continuous(
  options: {
    steps?: { delayDays: number; template: string }[];
    endsAt?: number;
    status?: string;
  } = {},
) {
  const id = uuidv7();
  const steps = options.steps ?? [
    { delayDays: 0, template: CANARY },
    { delayDays: 1, template: `${CANARY}-two` },
  ];
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
       template, trigger, steps, starts_at, ends_at, created_by, filter_snapshot, filter_version,
       rules_snapshot, approved_by, approved_at, pause_reason, paused_at)
     VALUES ($1, $2, $3, $4, 'drip', $5, $6, NULL, $7::jsonb, $8::jsonb, $9, $10, $11,
       '{}'::jsonb, 1, $12::jsonb, $13, $9,
       CASE $6 WHEN 'paused' THEN 'manual' WHEN 'auto_paused' THEN 'error_rate' END,
       CASE WHEN $6 IN ('paused', 'auto_paused') THEN now() END)`,
    [
      id,
      w.tenant,
      w.A,
      w.accA,
      `Continuous ${id}`,
      options.status ?? 'running',
      JSON.stringify({ type: 'new_customer', delayMinutes: 0 }),
      JSON.stringify(steps),
      iso(NOW - DAY),
      iso(options.endsAt ?? NOW + 3 * DAY),
      w.actors.owner.userId,
      JSON.stringify({
        sendWindowStart: '08:00',
        sendWindowEnd: '20:00',
        maxPerCustomer7d: 2,
        autoPauseErrorPct: 10,
      }),
      w.actors.owner.userId,
    ],
  );
  return id;
}

async function person(options: { threads?: boolean; account?: string; status?: string } = {}) {
  const customer = uuidv7();
  await w.exec(
    `INSERT INTO customers (id, tenant_id, source, created_at, full_name)
     VALUES ($1, $2, 'manual', $3::timestamptz, $4)`,
    [customer, w.tenant, iso(NOW - 3 * DAY), `Khach ${customer}`],
  );
  if (options.threads === false) return { customer, threads: [] as string[] };
  const thread = uuidv7();
  await w.exec(
    `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
       thread_type, thread_id, status, status_at, last_inbound_at, last_message_at)
     VALUES ($1, $2, $3, $4, $5, 'user', $6, $7, $8::timestamptz, $8::timestamptz, $8::timestamptz)`,
    [
      thread,
      w.tenant,
      w.A,
      options.account ?? w.accA,
      customer,
      `thr-${thread}`,
      options.status ?? 'done',
      iso(NOW - 3 * DAY),
    ],
  );
  return { customer, threads: [thread] };
}

async function addThread(
  customer: string,
  account: string,
  lastInboundAt: number,
  status = 'done',
) {
  const thread = uuidv7();
  await w.exec(
    `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
       thread_type, thread_id, status, status_at, last_inbound_at, last_message_at)
     VALUES ($1, $2, $3, $4, $5, 'user', $6, $7, now(), $8::timestamptz, $8::timestamptz)`,
    [
      thread,
      w.tenant,
      account === w.accB ? w.B : w.A,
      account,
      customer,
      `thr-${thread}`,
      status,
      iso(lastInboundAt),
    ],
  );
  return thread;
}

async function enroll(
  campaignId: string,
  customer: string,
  options: {
    dueAt?: number;
    step?: number;
    currentStep?: number;
    status?: 'pending' | 'queued' | 'sent' | 'failed' | 'skipped';
    enrollmentStatus?: string;
    stopReason?: string | null;
    conversation?: string | null;
    account?: string;
  } = {},
) {
  const enrollment = uuidv7();
  const recipient = uuidv7();
  const status = options.status ?? 'pending';
  const dueAt = options.dueAt ?? NOW;
  const step = options.step ?? 1;
  const conversation =
    options.conversation === undefined
      ? ((
          await w.rows<{ id: string }>(sql`SELECT id::text AS id FROM conversations
            WHERE customer_id = ${customer}::uuid AND channel_account_id = ${options.account ?? w.accA}::uuid
              AND thread_type = 'user' ORDER BY id LIMIT 1`)
        )[0]?.id ?? null)
      : options.conversation;
  const reason = status === 'failed' ? 'temporary' : status === 'skipped' ? 'steps_changed' : null;
  const message = status === 'sent' || status === 'failed' ? uuidv7() : null;
  await w.exec(
    `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id, source_key,
       trigger_type, anchor_at, status, stop_reason, current_step, ended_at)
     VALUES ($1, $2, $3, $4, 'customer', 'new_customer', $5::timestamptz, $6, $7, $8,
       CASE WHEN $6 <> 'active' THEN now() END)`,
    [
      enrollment,
      w.tenant,
      campaignId,
      customer,
      iso(dueAt),
      options.enrollmentStatus ?? 'active',
      options.stopReason ?? null,
      options.currentStep ?? step,
    ],
  );
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
       conversation_id, status, enrollment_id, step_no, due_at, queued_at, reason_code, message_id,
       message_sent_at, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz,
       CASE WHEN $7 IN ('queued', 'sent', 'failed') THEN $10::timestamptz END, $11, $12::uuid,
       CASE WHEN $12::uuid IS NOT NULL THEN $10::timestamptz END,
       CASE WHEN $7 IN ('sent', 'failed', 'skipped') THEN $10::timestamptz END)`,
    [
      recipient,
      w.tenant,
      campaignId,
      options.account ?? w.accA,
      customer,
      conversation,
      status,
      enrollment,
      step,
      iso(dueAt),
      reason,
      message,
    ],
  );
  return { enrollment, recipient, conversation };
}

const recipients = (campaignId: string) =>
  w.rows<{
    id: string;
    enrollment: string;
    step: number;
    status: string;
    reason: string | null;
    due: string | null;
    conversation: string | null;
  }>(sql`SELECT id::text AS id, enrollment_id::text AS enrollment, step_no AS step, status,
      reason_code AS reason, due_at::text AS due, conversation_id::text AS conversation
    FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid ORDER BY id`);

const sendJobs = (campaignId: string) =>
  w.rows<{
    recipient: string;
    payload: unknown;
  }>(sql`SELECT payload->'data'->>'recipientId' AS recipient,
      payload FROM outbox_events WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.send'
      AND payload->'data'->>'recipientId' IN (SELECT id::text FROM campaign_recipients
        WHERE campaign_id = ${campaignId}::uuid) ORDER BY id`);

it('feeds due steps, chooses the newest A thread, and leaves a future step untouched', async () => {
  const c = await continuous();
  const p = await person({ threads: false });
  const older = await addThread(p.customer, w.accA, NOW - 3 * DAY);
  const newer = await addThread(p.customer, w.accA, NOW - 2 * DAY);
  await addThread(p.customer, w.accB, NOW - 4 * DAY);
  const due = await enroll(c, p.customer, { conversation: older });
  const future = await enroll(c, (await person()).customer, { dueAt: NOW + 1 });
  expect(await run(c)).toBe(FEED_TICK_MS);
  expect((await recipients(c)).find((r) => r.id === due.recipient)).toMatchObject({
    status: 'queued',
    conversation: newer,
  });
  expect((await recipients(c)).find((r) => r.id === future.recipient)?.status).toBe('pending');
  expect(await sendJobs(c)).toHaveLength(1);
  expect(JSON.stringify((await sendJobs(c))[0]!.payload)).not.toContain(CANARY);
});

it('skips no thread, open conversation, recent contact, and an expired due step', async () => {
  const c = await continuous();
  const noThread = await person({ threads: false });
  const open = await person({ status: 'open' });
  const recent = await person();
  await w.exec(
    `INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
      direction, origin, msg_type, content_kind, text, external_message_id, send_status, sent_by_user_id,
      received_at) VALUES ($1, $2, $3::timestamptz, $4, $5, 'outbound', 'staff', 'webchat', 'text',
      'staff', $6, 'sent', $7, $3::timestamptz)`,
    [
      uuidv7(),
      w.tenant,
      iso(NOW - 2 * HOUR),
      recent.threads[0],
      w.accA,
      uuidv7(),
      w.actors.owner.userId,
    ],
  );
  const expired = await person();
  await enroll(c, noThread.customer, { conversation: null });
  await enroll(c, open.customer);
  await enroll(c, recent.customer);
  await enroll(c, expired.customer, { dueAt: NOW - DAY - 1 });
  await run(c);
  expect((await recipients(c)).map((r) => r.reason).sort()).toEqual([
    'expired',
    'no_thread',
    'open_conversation',
    'recent_contact',
  ]);
});

it('advances sent and skipped steps once, completes the last and changed step, and never advances queued', async () => {
  const c = await continuous({
    steps: [
      { delayDays: 0, template: CANARY },
      { delayDays: 1, template: 'two' },
    ],
  });
  const sent = await person();
  const skipped = await person();
  const queued = await person();
  const a = await enroll(c, sent.customer, { status: 'sent', conversation: sent.threads[0] });
  const b = await enroll(c, skipped.customer, {
    status: 'skipped',
    conversation: skipped.threads[0],
  });
  await enroll(c, queued.customer, { status: 'queued', conversation: queued.threads[0] });
  await run(c);
  const rows = await recipients(c);
  expect(
    rows.filter((r) => r.enrollment === a.enrollment || r.enrollment === b.enrollment),
  ).toHaveLength(4);
  expect(rows.filter((r) => r.step === 2).every((r) => r.status === 'pending')).toBe(true);
  const q = rows.find((r) => r.enrollment !== a.enrollment && r.enrollment !== b.enrollment);
  expect(q?.step).toBe(1);

  const last = await continuous({
    steps: [
      { delayDays: 0, template: 'one' },
      { delayDays: 1, template: 'last' },
    ],
  });
  const lp = await person();
  const le = await enroll(last, lp.customer, {
    status: 'failed',
    step: 2,
    currentStep: 2,
    conversation: lp.threads[0],
  });
  await run(last);
  expect(
    await w.rows(
      sql`SELECT status, ended_at IS NOT NULL AS ended FROM campaign_enrollments WHERE id = ${le.enrollment}::uuid`,
    ),
  ).toEqual([{ status: 'completed', ended: true }]);
});

it('returns the continuous slot boundary, caps closed windows, and never completes with no work', async () => {
  const c = await continuous();
  const p = await person();
  await enroll(c, p.customer);
  expect(await run(c, { now: NIGHT, addedAt: NIGHT })).toBeLessThanOrEqual(CONTINUOUS_MAX_DELAY_MS);
  expect((await recipients(c))[0]!.status).toBe('pending');

  const boundary = await continuous();
  const b = await person();
  await enroll(boundary, b.customer);
  expect(await run(boundary, { now: NOW + HOUR, addedAt: NOW + 30_000 })).toBeNull();
  expect((await recipients(boundary))[0]!.status).toBe('pending');

  const empty = await continuous();
  expect(await run(empty)).toBe(FEED_FULL_RETRY_MS);
  expect(
    await w.rows<{ status: string }>(sql`SELECT status FROM campaigns WHERE id = ${empty}::uuid`),
  ).toEqual([{ status: 'running' }]);
});

it('stops on an opted-out enrollment and campaign end without creating a next step', async () => {
  const stopped = await continuous();
  const p = await person();
  const e = await enroll(stopped, p.customer, {
    enrollmentStatus: 'stopped',
    stopReason: 'opted_out',
  });
  await run(stopped);
  expect((await recipients(stopped)).find((r) => r.id === e.recipient)).toMatchObject({
    status: 'skipped',
    reason: 'opted_out',
  });

  const ended = await continuous({ endsAt: NOW });
  const ep = await person();
  const ee = await enroll(ended, ep.customer);
  await run(ended);
  expect((await recipients(ended)).find((r) => r.id === ee.recipient)).toMatchObject({
    status: 'skipped',
    reason: 'campaign_ended',
  });
  expect((await recipients(ended)).filter((r) => r.step > 1)).toHaveLength(0);
});

/** Friends of the account: strangers would wait 5 minutes for each other. */
const befriend = (people: { threads: string[] }[]) =>
  w.exec(
    `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id, is_friend,
       last_synced_at)
     SELECT gen_random_uuid(), tenant_id, channel_account_id, 'user', thread_id, true, now()
     FROM conversations WHERE id = ANY($1::uuid[])`,
    [people.map((p) => p.threads[0])],
  );

it('a due stranger waits their turn while a due friend is fed', async () => {
  const c = await continuous();
  const last = await person();
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
      customer_id, conversation_id, status, queued_at) VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7)`,
    [uuidv7(), w.tenant, c, w.accA, last.customer, last.threads[0], iso(NOW - 1000)],
  );
  const stranger = await person();
  const friend = await person();
  await befriend([friend]);
  await enroll(c, stranger.customer);
  await enroll(c, friend.customer);
  await run(c);
  const rows = await w.rows<{ customer: string; status: string }>(sql`SELECT
      customer_id::text AS customer, status
    FROM campaign_recipients WHERE campaign_id = ${c}::uuid`);
  expect(rows.find((r) => r.customer === friend.customer)?.status).toBe('queued');
  expect(rows.find((r) => r.customer === stranger.customer)?.status).toBe('pending');
});

it('serializes two feeders and resumes after a crash without duplicate jobs', async () => {
  const c = await continuous();
  const targets = await Promise.all(Array.from({ length: 10 }, () => person()));
  await befriend(targets);
  for (const p of targets) await enroll(c, p.customer);
  await Promise.all([run(c), run(c)]);
  expect((await sendJobs(c)).length).toBe(10);

  const resumed = await continuous();
  const crashTargets = await Promise.all(Array.from({ length: 10 }, () => person()));
  await befriend(crashTargets);
  for (const p of crashTargets) await enroll(resumed, p.customer);
  await expect(run(resumed, { failAfter: 5 })).rejects.toThrow('TEST_CRASH');
  expect((await sendJobs(resumed)).length).toBe(3);
  await run(resumed);
  expect((await sendJobs(resumed)).length).toBe(10);
  expect(
    (await sendJobs(resumed)).every((j) => JSON.stringify(j.payload).indexOf(CANARY) < 0),
  ).toBe(true);
});

it('returns full at the account cap and leaves paused, gated, and foreign campaigns unchanged', async () => {
  const c = await continuous();
  const pending = await person();
  await enroll(c, pending.customer);
  for (let i = 0; i < 20; i++) {
    const p = await person();
    await w.exec(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
        customer_id, conversation_id, status, queued_at) VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7)`,
      [uuidv7(), w.tenant, c, w.accA, p.customer, p.threads[0], iso(NOW)],
    );
  }
  expect(await run(c)).toBe(FEED_FULL_RETRY_MS);
  expect((await recipients(c)).find((r) => r.status === 'pending')).toBeDefined();

  const paused = await continuous({ status: 'paused' });
  const pp = await person();
  await enroll(paused, pp.customer);
  expect(await run(paused)).toBeNull();
  const foreign = await w.create('foreign');
  await w.force(foreign.id, 'running', w.otherTenant);
  expect(await run(foreign.id)).toBeNull();
});
