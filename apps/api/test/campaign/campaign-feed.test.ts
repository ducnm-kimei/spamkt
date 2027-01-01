// S6-09b: the campaign.dispatch feed loop. One pending recipient per transaction (erd.md decision
// 42) becomes skipped(reason) or queued + one campaign.send job on its account's send queue; at most
// 20 queued recipients wait per account; the window, frequency cap, opt-out (whole merge lineage),
// open conversation / recent contact and the not-yet-friend quota (Q-49 (b)) are checked on the
// server. The clock is fixed at 10:00 VN two local days ahead: rows queued during the test (real
// clock) then fall outside the hourly and daily quota windows, and rows a case places relative to
// that clock still count.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { UNFRIENDED_LIMIT } from '@spamkt/shared';
import '../support/low-campaign-quota.js';
import {
  type CampaignLookupFn,
  createCampaignDispatchHandlers,
  FEED_FULL_RETRY_MS,
  FEED_TICK_MS,
} from '../../src/modules/campaign/campaign-dispatch.job.js';
import { hasUnfinishedRecipients } from '../../src/modules/campaign/campaign-feed.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { type Campaign, transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});
// Each case starts with no active campaign and nothing waiting on the account.
beforeEach(async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
  await w.exec(`UPDATE campaign_recipients SET status = 'skipped', reason_code = 'campaign_cancelled',
      decided_at = now() WHERE status IN ('pending', 'queued') AND message_id IS NULL`);
});

const LOCAL_DAY = new Date(Date.now() + 7 * 3_600_000 + 2 * 86_400_000).toISOString().slice(0, 10);
const at = (hm: string) => Date.parse(`${LOCAL_DAY}T${hm}:00+07:00`);
const NOW = at('10:00');
const NIGHT = at('21:00');
const MIN = 60_000;
const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
/** Runs campaign.dispatch v1 on the clock `now`; returns the delay asked for, else null. With
 * `failAfter`, the job context throws instead of opening transaction number failAfter + 1. */
async function run(
  campaignId: string,
  opts: { now?: number; tenantId?: string; failAfter?: number; lookup?: CampaignLookupFn } = {},
): Promise<number | null> {
  const now = opts.now ?? NOW;
  const tenantId = opts.tenantId ?? w.tenant;
  const handler = createCampaignDispatchHandlers({
    now: () => now,
    ...(opts.lookup ? { lookup: opts.lookup } : {}),
  })['campaign.dispatch']?.[1];
  let calls = 0;
  try {
    await (handler as JobRunner).run(
      { campaignId },
      {
        tenantId,
        jobId: uuidv7(),
        inTenant: (fn) => {
          calls += 1;
          if (opts.failAfter !== undefined && calls > opts.failAfter)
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

let dayN = 0;
/** A creation day of its own, so each case's filter matches only its own customers. */
const freshDay = () => {
  const d = new Date(Date.UTC(2014, 0, 1 + dayN++)).toISOString().slice(0, 10);
  return { at: `${d}T05:00:00Z`, filter: { createdFrom: d, createdTo: d } };
};
type Day = ReturnType<typeof freshDay>;

/** A customer of `day` (merged into `merged` when given) with a user thread on account A. */
async function customer(
  day: Day,
  opts: { status?: string; merged?: string; thread?: boolean } = {},
): Promise<{ id: string; conversation: string }> {
  const id = uuidv7();
  const conversation = uuidv7();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, created_at,
        full_name, merged_into_id, merged_at)
      VALUES (${id}, ${w.tenant}, 'manual', ${day.at}::timestamptz, 'Khach ' || ${id},
        ${opts.merged ?? null}::uuid, CASE WHEN ${opts.merged ?? null}::uuid IS NULL THEN NULL ELSE now() END)`);
    if (opts.thread !== false)
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${conversation}, ${w.tenant}, ${w.A}, ${w.accA}, ${id}, 'user',
          ${`thr-${uuidv7()}`}, ${opts.status ?? 'done'}, now(), now())`);
  });
  return { id, conversation };
}
const customers = async (day: Day, n: number) => {
  const list = [];
  for (let i = 0; i < n; i++) list.push(await customer(day));
  return list;
};

/** A branch-A campaign on account A forced to scheduled (due) with `filter`. */
async function scheduled(filter: object, who: 'ma' | 'mc' = 'ma'): Promise<Campaign> {
  const c = await w.create(who);
  await w.exec(
    `UPDATE campaigns SET status = 'scheduled', starts_at = now() - interval '1 minute',
       filter_snapshot = $2::jsonb, filter_version = 1, rules_snapshot = '{}'::jsonb,
       approved_by = $3, approved_at = now()
     WHERE id = $1`,
    [c.id, JSON.stringify(filter), w.actors.owner.userId],
  );
  return c;
}
/** A scheduled campaign of `day`, snapshotted at night: running, its recipients still pending. */
async function snapshotted(day: Day): Promise<Campaign> {
  const c = await scheduled(day.filter);
  expect(await run(c.id, { now: NIGHT })).toBe(11 * 60 * MIN);
  return c;
}
/** A cancelled campaign of account A holding queued recipients at the given times. */
async function queuedEarlier(list: { customer: string; conversation: string; at: number }[]) {
  const old = await w.create('ma');
  await w.force(old.id, 'cancelled');
  for (const r of list)
    await w.exec(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, status, queued_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7::timestamptz)`,
      [uuidv7(), w.tenant, old.id, w.accA, r.customer, r.conversation, iso(r.at)],
    );
}

type Row = { id: string; customer: string; status: string; reason: string | null };
const recipients = (campaignId: string, tenant = w.tenant) =>
  withTenant(tenant, async (tx) => {
    const { rows } = await tx.execute<Row & { message: string | null }>(sql`SELECT id::text AS id,
        customer_id::text AS customer, status, reason_code AS reason, message_id::text AS message
      FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid ORDER BY id`);
    for (const r of rows) expect(r.message).toBeNull();
    return rows.map((row) => {
      const { message: _ignored, ...r } = row;
      void _ignored;
      return r;
    });
  });
const campaignStatus = async (id: string) =>
  (await w.rows<{ status: string }>(sql`SELECT status FROM campaigns WHERE id = ${id}::uuid`))[0]
    ?.status;
const count = (rows: Row[], status: string) => rows.filter((r) => r.status === status).length;
/** campaign.send jobs per recipient of the campaign. */
const sendJobs = async (campaignId: string) =>
  w.rows<{ recipient: string; n: number; account: string }>(sql`SELECT
      payload->'data'->>'recipientId' AS recipient, count(*)::int AS n,
      min(payload->>'channelAccountId') AS account
    FROM outbox_events WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.send'
      AND payload->'data'->>'recipientId' IN (SELECT id::text FROM campaign_recipients
        WHERE campaign_id = ${campaignId}::uuid)
    GROUP BY 1`);

it('keeps at most 20 queued per account, one campaign.send each, across campaigns', async () => {
  const day = freshDay();
  await customers(day, 25);
  const c = await scheduled(day.filter);
  expect(await run(c.id)).toBe(FEED_TICK_MS);
  let rows = await recipients(c.id);
  expect([count(rows, 'queued'), count(rows, 'pending')]).toEqual([20, 5]);
  expect(await run(c.id)).toBe(FEED_FULL_RETRY_MS);
  rows = await recipients(c.id);
  expect([count(rows, 'queued'), count(rows, 'pending')]).toEqual([20, 5]);
  const jobs = await sendJobs(c.id);
  expect(jobs).toHaveLength(20);
  expect(jobs.every((j) => j.n === 1 && j.account === w.accA)).toBe(true);
  const queuedIds = rows.filter((r) => r.status === 'queued').map((r) => r.id);
  expect(jobs.map((j) => j.recipient).sort()).toEqual([...queuedIds].sort());

  // A second campaign on the same account: the ceiling counts every campaign.
  const day2 = freshDay();
  await customers(day2, 5);
  const c2 = await scheduled(day2.filter);
  expect(await run(c2.id)).toBe(FEED_FULL_RETRY_MS);
  const rows2 = await recipients(c2.id);
  expect([count(rows2, 'queued'), count(rows2, 'pending')]).toEqual([0, 5]);
  expect(await sendJobs(c2.id)).toEqual([]);
}, 60_000);

it('queues nothing outside the send window and waits for the next 08:00', async () => {
  const day = freshDay();
  await customers(day, 2);
  const c = await scheduled(day.filter);
  expect(await run(c.id, { now: NIGHT })).toBe(at('08:00') + DAY_MS - NIGHT);
  expect(count(await recipients(c.id), 'queued')).toBe(0);
  expect(await sendJobs(c.id)).toEqual([]);
});

it('two campaigns racing on one customer stay under the weekly cap', async () => {
  const day = freshDay();
  const x = await customer(day);
  await queuedEarlier([{ customer: x.id, conversation: x.conversation, at: NOW - 3 * DAY_MS }]);
  const [c1, c2] = [await scheduled(day.filter), await scheduled(day.filter)];
  await Promise.all([run(c1.id), run(c2.id)]);
  const rows = [...(await recipients(c1.id)), ...(await recipients(c2.id))];
  expect(rows.map((r) => [r.status, r.reason]).sort()).toEqual([
    ['queued', null],
    ['skipped', 'frequency_cap'],
  ]);
  expect((await sendJobs(c1.id)).length + (await sendJobs(c2.id)).length).toBe(1);
});

it('skips a recipient whose profile was merged after the snapshot', async () => {
  const day = freshDay();
  const x = await customer(day);
  const c = await snapshotted(day);
  const kept = await customer(freshDay(), { thread: false });
  await w.exec(`UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1`, [
    x.id,
    kept.id,
  ]);
  await run(c.id);
  expect(await recipients(c.id)).toEqual([
    expect.objectContaining({ customer: x.id, status: 'skipped', reason: 'merged' }),
  ]);
  expect(await sendJobs(c.id)).toEqual([]);
});

it('skips a kept profile whose merged profile already got this campaign', async () => {
  const day = freshDay();
  const x = await customer(day);
  const c = await snapshotted(day);
  const child = await customer(freshDay(), { merged: x.id });
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
       conversation_id, status, message_id, message_sent_at, queued_at, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'sent', $7, now(), now() - interval '1 hour', now())`,
    [uuidv7(), w.tenant, c.id, w.accA, child.id, child.conversation, uuidv7()],
  );
  await run(c.id);
  const rows = await w.rows<Row>(sql`SELECT id::text AS id, customer_id::text AS customer,
      status, reason_code AS reason FROM campaign_recipients WHERE campaign_id = ${c.id}::uuid`);
  expect(rows.find((r) => r.customer === x.id)).toMatchObject({
    status: 'skipped',
    reason: 'merged',
  });
  expect(await sendJobs(c.id)).toEqual([]);
});

it("a merged profile's row without a message does not block the kept one", async () => {
  const day = freshDay();
  const x = await customer(day);
  const c = await snapshotted(day);
  const child = await customer(freshDay(), { merged: x.id });
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
       conversation_id, status, queued_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'queued', now() - interval '1 hour')`,
    [uuidv7(), w.tenant, c.id, w.accA, child.id, child.conversation],
  );
  await run(c.id);
  const rows = await recipients(c.id);
  const kept = rows.find((r) => r.customer === x.id);
  expect(kept).toMatchObject({ status: 'queued', reason: null });
  expect(await sendJobs(c.id)).toEqual([{ recipient: kept!.id, n: 1, account: w.accA }]);
});

it('a message of another campaign on the lineage only counts toward the cap', async () => {
  const day = freshDay();
  const x = await customer(day);
  const c = await snapshotted(day);
  const child = await customer(freshDay(), { merged: x.id });
  const old = await w.create('ma');
  await w.force(old.id, 'cancelled');
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
       conversation_id, status, message_id, message_sent_at, queued_at, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'sent', $7, now(), now() - interval '1 hour', now())`,
    [uuidv7(), w.tenant, old.id, w.accA, child.id, child.conversation, uuidv7()],
  );
  await run(c.id);
  const rows = await w.rows<Row>(sql`SELECT id::text AS id, customer_id::text AS customer,
      status, reason_code AS reason FROM campaign_recipients WHERE campaign_id = ${c.id}::uuid`);
  expect(rows).toEqual([
    expect.objectContaining({ customer: x.id, status: 'queued', reason: null }),
  ]);
  expect(await sendJobs(c.id)).toEqual([{ recipient: rows[0]!.id, n: 1, account: w.accA }]);
});

it.each([
  ['failed', 'not_connected', 'queued', null, 1],
  ['skipped', 'window_closed', 'queued', null, 1],
  ['failed', 'blocked', 'skipped', 'merged', 0],
  ['skipped', 'send_expired', 'skipped', 'merged', 0],
] as const)(
  'a merged profile with a %s/%s message leaves the kept profile %s',
  async (status, reason, expectedStatus, expectedReason, jobCount) => {
    const day = freshDay();
    const x = await customer(day);
    const c = await snapshotted(day);
    const child = await customer(freshDay(), { merged: x.id });
    await w.exec(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, status, reason_code, message_id, message_sent_at, queued_at, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), now() - interval '1 hour', now())`,
      [uuidv7(), w.tenant, c.id, w.accA, child.id, child.conversation, status, reason, uuidv7()],
    );
    await run(c.id);
    const rows = await w.rows<Row>(sql`SELECT id::text AS id, customer_id::text AS customer,
        status, reason_code AS reason FROM campaign_recipients WHERE campaign_id = ${c.id}::uuid`);
    const kept = rows.find((r) => r.customer === x.id);
    expect(kept).toMatchObject({ status: expectedStatus, reason: expectedReason });
    expect(await sendJobs(c.id)).toEqual(
      jobCount === 1 ? [{ recipient: kept!.id, n: 1, account: w.accA }] : [],
    );
  },
);

it('skips a recipient merged by a transaction that commits while the feed waits on its lock', async () => {
  const day = freshDay();
  const x = await customer(day);
  const c = await snapshotted(day);
  const kept = await customer(freshDay(), { thread: false });
  // The merge holds the customer row lock; the feed starts (outside that transaction's async
  // context) and blocks on it, then the merge commits.
  let locked!: () => void;
  let release!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const merge = withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`UPDATE customers SET merged_into_id = ${kept.id}::uuid, merged_at = now()
      WHERE id = ${x.id}::uuid`);
    locked();
    await gate;
  });
  await isLocked;
  const feed = run(c.id).then(
    (v) => ({ ok: true, v }),
    (error: unknown) => ({ ok: false, error }),
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  release();
  await merge;
  expect(await feed).toEqual(expect.objectContaining({ ok: true }));
  expect(await recipients(c.id)).toEqual([
    expect.objectContaining({ customer: x.id, status: 'skipped', reason: 'merged' }),
  ]);
  expect(await sendJobs(c.id)).toEqual([]);
});

it('skips a customer opted out on another profile of its merge lineage', async () => {
  const day = freshDay();
  const x = await customer(day);
  const child = await customer(day, { merged: x.id, thread: false });
  await withTenant(w.tenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs (tenant_id, customer_id, status, source, changed_by, changed_at)
      VALUES (${w.tenant}, ${child.id}, 'opted_out', 'staff', ${w.actors.owner.userId}, now())`),
  );
  const c = await scheduled(day.filter);
  await run(c.id);
  expect(await recipients(c.id)).toEqual([
    expect.objectContaining({ customer: x.id, status: 'skipped', reason: 'opted_out' }),
  ]);
});

it('skips an open conversation and a staff message 2 hours ago', async () => {
  const day = freshDay();
  const open = await customer(day, { status: 'open' });
  const recent = await customer(day);
  const sent = iso(NOW - 2 * 60 * MIN);
  await withTenant(w.tenant, (tx) =>
    tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
        send_status, sent_by_user_id, received_at)
      VALUES (${uuidv7()}, ${w.tenant}, ${sent}::timestamptz, ${recent.conversation}, ${w.accA},
        'outbound', 'staff', 'webchat', 'text', 'xin chao', ${uuidv7()}, 'sent',
        ${w.actors.owner.userId}, ${sent}::timestamptz)`),
  );
  const c = await scheduled(day.filter);
  await run(c.id);
  const rows = await recipients(c.id);
  expect(rows.find((r) => r.customer === open.id)).toMatchObject({
    status: 'skipped',
    reason: 'open_conversation',
  });
  expect(rows.find((r) => r.customer === recent.id)).toMatchObject({
    status: 'skipped',
    reason: 'recent_contact',
  });
});

/** Turns on the given option columns of a campaign. */
const lift = (id: string, ...columns: string[]) =>
  w.exec(`UPDATE campaigns SET ${columns.map((c) => `${c} = true`).join(', ')} WHERE id = $1`, [
    id,
  ]);
const knownUid = (customerId: string, account: string) =>
  withTenant(w.tenant, async (tx) => {
    const uid = `uid-${uuidv7()}`;
    await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind,
        channel_account_id, value)
      VALUES (${uuidv7()}, ${w.tenant}, ${customerId}, 'zalo_uid', ${account}, ${uid})`);
    return uid;
  });
const threadsOf = (customerId: string) =>
  w.rows<{ uid: string; account: string; status: string }>(sql`SELECT thread_id AS uid,
      channel_account_id::text AS account, status
    FROM conversations WHERE customer_id = ${customerId}::uuid`);

it('messageFirst opens the thread of a uid known on the sending account only', async () => {
  const day = freshDay();
  const known = await customer(day, { thread: false });
  const elsewhere = await customer(day, { thread: false });
  const unknown = await customer(day, { thread: false });
  const uid = await knownUid(known.id, w.accA);
  await knownUid(elsewhere.id, w.accB);
  const c = await scheduled(day.filter);
  await lift(c.id, 'message_first');
  await run(c.id);
  const rows = await recipients(c.id);
  expect(rows.find((r) => r.customer === known.id)).toMatchObject({ status: 'queued' });
  for (const x of [elsewhere, unknown])
    expect(rows.find((r) => r.customer === x.id)).toMatchObject({
      status: 'skipped',
      reason: 'no_thread',
    });
  expect(await threadsOf(known.id)).toEqual([{ uid, account: w.accA, status: 'waiting' }]);
  expect(await threadsOf(elsewhere.id)).toEqual([]);
  expect(await sendJobs(c.id)).toHaveLength(1);
});

it('without messageFirst a known uid is still skipped no_thread and no thread is opened', async () => {
  const day = freshDay();
  const x = await customer(day, { thread: false });
  await knownUid(x.id, w.accA);
  const c = await scheduled(day.filter);
  await run(c.id);
  expect(await recipients(c.id)).toEqual([
    expect.objectContaining({ status: 'skipped', reason: 'no_thread' }),
  ]);
  expect(await threadsOf(x.id)).toEqual([]);
});

it('messageFirst waits for the send window before it opens a thread', async () => {
  const day = freshDay();
  const x = await customer(day, { thread: false });
  await knownUid(x.id, w.accA);
  const c = await scheduled(day.filter);
  await lift(c.id, 'message_first');
  expect(await run(c.id, { now: NIGHT })).not.toBeNull();
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['pending']);
  expect(await threadsOf(x.id)).toEqual([]);
});

it('messageFirst never reaches an opted-out customer', async () => {
  const day = freshDay();
  const x = await customer(day, { thread: false });
  await knownUid(x.id, w.accA);
  await withTenant(w.tenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs (tenant_id, customer_id, status, source, changed_by, changed_at)
      VALUES (${w.tenant}, ${x.id}, 'opted_out', 'staff', ${w.actors.owner.userId}, now())`),
  );
  const c = await scheduled(day.filter);
  await lift(c.id, 'message_first', 'include_open_conversations', 'include_recent_contacts');
  await run(c.id);
  expect(await recipients(c.id)).toEqual([
    expect.objectContaining({ status: 'skipped', reason: 'opted_out' }),
  ]);
  expect(await threadsOf(x.id)).toEqual([]);
});

/** A phone-only customer; the fake Zalo answers by phone, never the real one. */
const phoneOf = (customerId: string) =>
  withTenant(w.tenant, async (tx) => {
    const phone = `+849${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value,
        value_bidx)
      VALUES (${uuidv7()}, ${w.tenant}, ${customerId}, 'phone', ${phone},
        sha256(convert_to(${phone}, 'UTF8')))`);
    return phone;
  });
type Answer =
  { status: 'found'; uid: string } | { status: 'not_found' | 'rate_limited' | 'failed' };
function fakeZalo(answers: Record<string, Answer>) {
  const asked: string[] = [];
  const lookup: CampaignLookupFn = async (input) => {
    asked.push(input.phone);
    const a = answers[input.phone] ?? { status: 'not_found' as const };
    if (a.status === 'found') return { ...input, ...a, globalId: null };
    if (a.status === 'failed') return { ...input, status: 'failed', reason: 'provider_error' };
    return { ...input, status: a.status };
  };
  return { asked, lookup };
}
/** The account's last lookup becomes old enough for the next turn. */
const nextTurn = () =>
  w.exec(`UPDATE campaign_recipients SET lookup_at = lookup_at - interval '145 seconds'
    WHERE lookup_at IS NOT NULL`);

it('lookupUnknown finds the Zalo of a phone, then opens the thread and queues', async () => {
  await nextTurn();
  const day = freshDay();
  const x = await customer(day, { thread: false });
  const phone = await phoneOf(x.id);
  const zalo = fakeZalo({ [phone]: { status: 'found', uid: `uid-${uuidv7()}` } });
  const c = await scheduled(day.filter);
  await lift(c.id, 'message_first', 'lookup_unknown');
  await run(c.id, { lookup: zalo.lookup });
  expect(zalo.asked).toEqual([phone]);
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['pending']);
  await run(c.id, { lookup: zalo.lookup });
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['queued']);
  expect(await threadsOf(x.id)).toHaveLength(1);
  expect(zalo.asked).toHaveLength(1);
});

it('asks for one phone per two minutes on an account and never holds back known customers', async () => {
  await nextTurn();
  const day = freshDay();
  const phones = [];
  for (let i = 0; i < 2; i += 1)
    phones.push(await phoneOf((await customer(day, { thread: false })).id));
  const threaded = await customer(day);
  const zalo = fakeZalo({});
  const c = await scheduled(day.filter);
  await lift(c.id, 'message_first', 'lookup_unknown');
  await run(c.id, { lookup: zalo.lookup });
  expect((await recipients(c.id)).find((r) => r.customer === threaded.id)).toMatchObject({
    status: 'queued',
  });
  expect(zalo.asked).toHaveLength(1);
  await run(c.id, { lookup: zalo.lookup });
  expect(zalo.asked).toHaveLength(1);
  await nextTurn();
  await run(c.id, { lookup: zalo.lookup });
  expect([...zalo.asked].sort()).toEqual([...phones].sort());
  expect((await recipients(c.id)).filter((r) => r.reason === 'zalo_not_found')).toHaveLength(2);
});

it('never opens a thread or looks a phone up for a customer the creator does not see', async () => {
  await nextTurn();
  const day = freshDay();
  const [byUid, byPhone] = [
    await customer(day, { thread: false }),
    await customer(day, { thread: false }),
  ];
  await knownUid(byUid.id, w.accA);
  const phone = await phoneOf(byPhone.id);
  const threaded = await customer(day);
  const zalo = fakeZalo({ [phone]: { status: 'found', uid: `uid-${uuidv7()}` } });
  // A custom role: campaigns and customers of branch A only.
  await w.exec(
    `INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
     SELECT tenant_id, role_id, 'customer.view', 'branch' FROM user_branch_roles WHERE user_id = $1`,
    [w.actors.mc.userId],
  );
  const c = await scheduled(day.filter, 'mc');
  await lift(c.id, 'message_first', 'lookup_unknown');
  await run(c.id, { lookup: zalo.lookup });
  const rows = await recipients(c.id);
  expect(rows.find((r) => r.customer === threaded.id)).toMatchObject({ status: 'queued' });
  for (const x of [byUid, byPhone])
    expect(rows.find((r) => r.customer === x.id)).toMatchObject({
      status: 'skipped',
      reason: 'no_thread',
    });
  // Also when the customer left the creator's sight after the snapshot.
  await w.exec(
    `UPDATE campaign_recipients SET status = 'pending', reason_code = NULL, decided_at = NULL
     WHERE campaign_id = $1 AND reason_code = 'no_thread'`,
    [c.id],
  );
  await run(c.id, { lookup: zalo.lookup });
  expect((await recipients(c.id)).filter((r) => r.reason === 'no_thread')).toHaveLength(2);
  expect(zalo.asked).toEqual([]);
  expect(await threadsOf(byUid.id)).toEqual([]);
});

it('never messages a second profile of a Zalo that belongs to another customer', async () => {
  await nextTurn();
  const day = freshDay();
  const [owner, twin] = [
    await customer(freshDay(), { thread: false }),
    await customer(day, { thread: false }),
  ];
  const globalId = `G${uuidv7()}`;
  await withTenant(w.tenant, (tx) =>
    tx.execute(sql`INSERT INTO customer_global_ids (tenant_id, global_id, customer_id,
        source_channel_account_id) VALUES (${w.tenant}, ${globalId}, ${owner.id}, ${w.accB})`),
  );
  const phone = await phoneOf(twin.id);
  const uid = `uid-${uuidv7()}`;
  const c = await scheduled(day.filter);
  await lift(c.id, 'message_first', 'lookup_unknown');
  await run(c.id, {
    lookup: async (i) => {
      expect(i.phone).toBe(phone);
      return { ...i, status: 'found', uid, globalId };
    },
  });
  expect(await recipients(c.id)).toMatchObject([{ status: 'skipped', reason: 'zalo_conflict' }]);
  expect(await threadsOf(twin.id)).toEqual([]);
  expect(await w.rows(sql`SELECT 1 FROM customer_identities WHERE value = ${uid}`)).toEqual([]);
});

it('a refused lookup is tried again; one without an answer is skipped after two tries', async () => {
  await nextTurn();
  const day = freshDay();
  const x = await customer(day, { thread: false });
  const phone = await phoneOf(x.id);
  const c = await scheduled(day.filter);
  await lift(c.id, 'message_first', 'lookup_unknown');
  const status = async (answer: Answer) => {
    await run(c.id, { lookup: fakeZalo({ [phone]: answer }).lookup });
    await nextTurn();
    return (await recipients(c.id)).map((r) => r.reason ?? r.status);
  };
  for (let i = 0; i < 3; i += 1)
    expect(await status({ status: 'rate_limited' })).toEqual(['pending']);
  expect(await status({ status: 'failed' })).toEqual(['pending']);
  expect(await status({ status: 'failed' })).toEqual(['lookup_failed']);
});

it('a Zalo that is another customer of the spa is never messaged for this phone', async () => {
  await nextTurn();
  const day = freshDay();
  const other = await customer(freshDay(), { thread: false });
  await w.exec(`UPDATE customers SET source = 'manual' WHERE id = $1`, [other.id]);
  const uid = await knownUid(other.id, w.accA);
  const x = await customer(day, { thread: false });
  const phone = await phoneOf(x.id);
  const c = await scheduled(day.filter);
  await lift(c.id, 'message_first', 'lookup_unknown');
  await run(c.id, { lookup: fakeZalo({ [phone]: { status: 'found', uid } }).lookup });
  expect(await recipients(c.id)).toEqual([
    expect.objectContaining({ status: 'skipped', reason: 'zalo_conflict' }),
  ]);
  expect(await threadsOf(x.id)).toEqual([]);
  expect(await threadsOf(other.id)).toEqual([]);
});

it('no phone is looked up without the option, at night, or for an opted-out customer', async () => {
  await nextTurn();
  const zalo = fakeZalo({});
  const day = freshDay();
  const x = await customer(day, { thread: false });
  await phoneOf(x.id);
  const off = await scheduled(day.filter);
  await lift(off.id, 'message_first');
  await run(off.id, { lookup: zalo.lookup });
  expect((await recipients(off.id)).map((r) => r.reason)).toEqual(['no_thread']);
  const on = await scheduled(day.filter);
  await lift(on.id, 'message_first', 'lookup_unknown');
  await run(on.id, { now: NIGHT, lookup: zalo.lookup });
  expect((await recipients(on.id)).map((r) => r.status)).toEqual(['pending']);
  await withTenant(w.tenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs (tenant_id, customer_id, status, source, changed_by, changed_at)
      VALUES (${w.tenant}, ${x.id}, 'opted_out', 'staff', ${w.actors.owner.userId}, now())`),
  );
  await run(on.id, { lookup: zalo.lookup });
  expect((await recipients(on.id)).map((r) => r.reason)).toEqual(['opted_out']);
  expect(zalo.asked).toEqual([]);
});

it('includeOpenConversations and includeRecentContacts queue those customers', async () => {
  const day = freshDay();
  const open = await customer(day, { status: 'open' });
  const recent = await customer(day);
  await w.exec(`UPDATE conversations SET last_inbound_at = $2 WHERE id = $1`, [
    recent.conversation,
    iso(NOW - 2 * 60 * MIN),
  ]);
  const c = await scheduled(day.filter);
  await lift(c.id, 'include_open_conversations');
  await run(c.id);
  const first = await recipients(c.id);
  expect(first.find((r) => r.customer === open.id)).toMatchObject({ status: 'queued' });
  expect(first.find((r) => r.customer === recent.id)).toMatchObject({ reason: 'recent_contact' });
  // Switched on and approved again: the snapshot brings the skipped customer back.
  await lift(c.id, 'include_recent_contacts');
  await w.exec(`UPDATE campaigns SET status = 'scheduled' WHERE id = $1`, [c.id]);
  await run(c.id);
  expect((await recipients(c.id)).find((r) => r.customer === recent.id)).toMatchObject({
    status: 'queued',
  });
});

it('defers the next recipient while 3 were queued on the account in the last hour', async () => {
  const earlier = await customers(freshDay(), 3);
  await queuedEarlier(
    earlier.map((e, i) => ({
      customer: e.id,
      conversation: e.conversation,
      at: NOW - (50 - 10 * i) * MIN,
    })),
  );
  const day = freshDay();
  await customer(day);
  const c = await scheduled(day.filter);
  expect(await run(c.id)).toBe(10 * MIN);
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['pending']);
  expect(await sendJobs(c.id)).toEqual([]);
});

/** The customer's thread on account A is with a Zalo friend of the account. */
const befriend = (conversation: string, isFriend = true) =>
  w.exec(
    `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id, is_friend,
       last_synced_at)
     SELECT $2, tenant_id, channel_account_id, 'user', thread_id, $3, now()
     FROM conversations WHERE id = $1`,
    [conversation, uuidv7(), isFriend],
  );
/** Runs `fn` with the real gap between strangers (this file switches it off). */
async function withGap(fn: () => Promise<void>) {
  const limit = UNFRIENDED_LIMIT as { minGapMs: number };
  limit.minGapMs = 5 * MIN;
  try {
    await fn();
  } finally {
    limit.minGapMs = 0;
  }
}

it('a stranger waits 5 minutes after the last stranger while every friend is still fed', () =>
  withGap(async () => {
    const [last] = await customers(freshDay(), 1);
    await queuedEarlier([
      { customer: last!.id, conversation: last!.conversation, at: NOW - 2 * MIN },
    ]);
    const day = freshDay();
    // Strangers come first in the list: they must not hold the friends behind them back.
    const strangers = await customers(day, 2);
    await befriend(strangers[1]!.conversation, false);
    const friends = await customers(day, 4);
    for (const f of friends) await befriend(f.conversation);
    const c = await scheduled(day.filter);
    expect(await run(c.id)).toBe(FEED_TICK_MS);
    const statusOf = async (list: { id: string }[]) => {
      const rows = await recipients(c.id);
      return list.map((x) => rows.find((r) => r.customer === x.id)?.status);
    };
    expect(await statusOf(friends)).toEqual(['queued', 'queued', 'queued', 'queued']);
    expect(await statusOf(strangers)).toEqual(['pending', 'pending']);
    // Only strangers are left: the job sleeps until the next turn.
    expect(await run(c.id)).toBe(3 * MIN);
    // The turn has come (5 minutes after the last one): a stranger goes out.
    await run(c.id, { now: NOW + 3 * MIN });
    expect(await statusOf(strangers)).toContain('queued');
  }));

it('a customer whose newest thread is with a stranger uid waits, whatever another uid is', () =>
  withGap(async () => {
    const [last] = await customers(freshDay(), 1);
    await queuedEarlier([{ customer: last!.id, conversation: last!.conversation, at: NOW - MIN }]);
    const day = freshDay();
    const x = await customer(day);
    await befriend(x.conversation);
    // A merged-in second uid on the same account, written to more recently: the message goes there.
    await w.exec(
      `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
         thread_type, thread_id, status, status_at, last_inbound_at, last_message_at, last_message_id)
       SELECT $2, tenant_id, branch_id, channel_account_id, customer_id, 'user', $3, 'done', now(),
         now() - interval '2 days', now() - interval '2 days', $4 FROM conversations WHERE id = $1`,
      [x.conversation, uuidv7(), `thr-${uuidv7()}`, uuidv7()],
    );
    const c = await scheduled(day.filter);
    await w.exec(`UPDATE conversations SET last_inbound_at = NULL WHERE id = $1`, [x.conversation]);
    expect(await run(c.id)).toBe(4 * MIN);
    expect((await recipients(c.id)).map((r) => r.status)).toEqual(['pending']);
  }));

it('a friend of another account only is a stranger on the sending account', () =>
  withGap(async () => {
    const [last] = await customers(freshDay(), 1);
    await queuedEarlier([{ customer: last!.id, conversation: last!.conversation, at: NOW - MIN }]);
    const day = freshDay();
    const x = await customer(day);
    await w.exec(
      `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id,
         is_friend, last_synced_at)
       SELECT $2, tenant_id, $3, 'user', thread_id, true, now() FROM conversations WHERE id = $1`,
      [x.conversation, uuidv7(), w.accB],
    );
    const c = await scheduled(day.filter);
    expect(await run(c.id)).toBe(4 * MIN);
    expect((await recipients(c.id)).map((r) => r.status)).toEqual(['pending']);
  }));

it('skips a contact whose Zalo account is deactivated and feeds the active one', async () => {
  const day = freshDay();
  const [off, on, former] = await customers(day, 3);
  for (const [x, status] of [
    [off!, 3],
    [on!, 0],
    [former!, 3],
  ] as const) {
    await befriend(x.conversation);
    await w.exec(
      `UPDATE channel_contacts SET account_status = $2 WHERE external_id =
         (SELECT thread_id FROM conversations WHERE id = $1)`,
      [x.conversation, status],
    );
  }
  // No longer a friend: the stored status is stale, the friend list no longer reports it.
  await w.exec(
    `UPDATE channel_contacts SET is_friend = false WHERE external_id =
       (SELECT thread_id FROM conversations WHERE id = $1)`,
    [former!.conversation],
  );
  const c = await scheduled(day.filter);
  await run(c.id);
  const rows = await recipients(c.id);
  const of = (id: string) => rows.find((r) => r.customer === id);
  expect(of(former!.id)?.status).not.toBe('skipped');
  expect(of(off!.id)).toMatchObject({ status: 'skipped', reason: 'zalo_account_disabled' });
  expect(of(on!.id)?.status).toBe('queued');
});

it('changes nothing for a paused campaign and ends the job', async () => {
  const day = freshDay();
  await customers(day, 2);
  const c = await snapshotted(day);
  await w.force(c.id, 'paused');
  const before = await recipients(c.id);
  expect(await run(c.id)).toBeNull();
  expect(await recipients(c.id)).toEqual(before);
  expect(count(before, 'pending')).toBe(2);
});

it('keeps the job alive while a recipient is still queued without a message', async () => {
  const day = freshDay();
  await customer(day);
  const c = await snapshotted(day);
  expect(await run(c.id)).toBe(FEED_TICK_MS);
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['queued']);
  // No pending left, one queued waiting for campaign.send: look again, do not end.
  expect(await run(c.id)).toBe(FEED_FULL_RETRY_MS);
  // campaign.send sent it back to pending (outside the window, defer): the job feeds it again.
  await w.exec(
    `UPDATE campaign_recipients SET status = 'pending', queued_at = NULL WHERE campaign_id = $1`,
    [c.id],
  );
  expect(await run(c.id)).toBe(FEED_TICK_MS);
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['queued']);
  // Nothing pending and nothing waiting: the job ends.
  await w.exec(
    `UPDATE campaign_recipients SET status = 'skipped', reason_code = 'opted_out', decided_at = now()
     WHERE campaign_id = $1`,
    [c.id],
  );
  expect(await run(c.id)).toBeNull();
  expect(await campaignStatus(c.id)).toBe('completed');
});

// The feed reads pending ids, then (only when none) asks one EXISTS covering pending and queued
// without a message. Two separate reads (queued, then pending) could miss a recipient that
// campaign.send moved queued -> pending in between: the job would end with it pending forever.
it('decides "nothing left" in one statement covering pending and queued without a message', async () => {
  const day = freshDay();
  await customer(day);
  const c = await snapshotted(day);
  const unfinished = () => withTenant(w.tenant, (tx) => hasUnfinishedRecipients(tx, c.id));
  const set = (cols: string) =>
    w.exec(`UPDATE campaign_recipients SET ${cols} WHERE campaign_id = $1`, [c.id]);
  // Sent back to pending by campaign.send after the feed saw no pending: still unfinished.
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['pending']);
  expect(await unfinished()).toBe(true);
  // Queued without a message: campaign.send may still send it back.
  await set(`status = 'queued', queued_at = now()`);
  expect(await unfinished()).toBe(true);
  // Queued with its message: campaign.send owns it now.
  await set(`message_id = '${uuidv7()}', message_sent_at = now()`);
  expect(await unfinished()).toBe(false);
  // Nothing pending or queued.
  await set(`status = 'skipped', reason_code = 'opted_out', decided_at = now(),
    message_id = NULL, message_sent_at = NULL`);
  expect(await unfinished()).toBe(false);
});

// A campaign.send job lost (unknown type, foreign account, a throw with attempts 1) leaves its
// recipient queued without a message: past CAMPAIGN_QUEUED_MAX_MS it is skipped send_expired, frees
// the account's waiting slot and the job ends instead of looking again forever.
it('skips send_expired a recipient queued without a message for over a day; the job ends', async () => {
  const day = freshDay();
  await customer(day);
  const c = await snapshotted(day);
  expect(await run(c.id)).toBe(FEED_TICK_MS);
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['queued']);
  await w.exec(
    `UPDATE campaign_recipients SET queued_at = now() - interval '25 hours' WHERE campaign_id = $1`,
    [c.id],
  );
  expect(await withTenant(w.tenant, (tx) => hasUnfinishedRecipients(tx, c.id))).toBe(false);
  expect(await run(c.id)).toBeNull();
  expect((await recipients(c.id)).map((r) => [r.status, r.reason])).toEqual([
    ['skipped', 'send_expired'],
  ]);
  expect(await campaignStatus(c.id)).toBe('completed');
});

it('does nothing for a running campaign of another tenant', async () => {
  const foreign = await w.create('foreign');
  await w.force(foreign.id, 'running', w.otherTenant);
  const before = await recipients(foreign.id, w.otherTenant);
  expect(await run(foreign.id, { tenantId: w.tenant })).toBeNull();
  expect(await recipients(foreign.id, w.otherTenant)).toEqual(before);
  const [row] = await withTenant(
    w.otherTenant,
    async (tx) =>
      (
        await tx.execute<{ status: string }>(
          sql`SELECT status FROM campaigns WHERE id = ${foreign.id}::uuid`,
        )
      ).rows,
  );
  expect(row?.status).toBe('running');
});

it('two runners in parallel queue each recipient once', async () => {
  const day = freshDay();
  await customers(day, 25);
  const c = await snapshotted(day);
  await Promise.all([run(c.id), run(c.id)]);
  const rows = await recipients(c.id);
  expect([count(rows, 'queued'), count(rows, 'pending')]).toEqual([20, 5]);
  const jobs = await sendJobs(c.id);
  expect(jobs).toHaveLength(20);
  expect(jobs.every((j) => j.n === 1)).toBe(true);
}, 60_000);

it('a runner that dies after 5 recipients is resumed without a second job', async () => {
  const day = freshDay();
  await customers(day, 25);
  const c = await snapshotted(day);
  // Transactions: 1 dispatch read, 2 feed tick, 3..7 five recipients; the 8th throws.
  await expect(run(c.id, { failAfter: 7 })).rejects.toThrow('TEST_CRASH');
  expect(count(await recipients(c.id), 'queued')).toBe(5);
  expect(await run(c.id)).toBe(FEED_FULL_RETRY_MS);
  const rows = await recipients(c.id);
  expect([count(rows, 'queued'), count(rows, 'pending')]).toEqual([20, 5]);
  const jobs = await sendJobs(c.id);
  expect(jobs).toHaveLength(20);
  expect(jobs.every((j) => j.n === 1)).toBe(true);
}, 60_000);

// Last: the account stays removed.
// S6-10a: a recipient skipped send_expired keeps its message, which may still leave; a failure
// other than the gateway's "never left" codes may have reached Zalo. Both count toward the weekly
// cap and the not-yet-friend quota; a never-sent failure or an expiry without a message does not.
type Earlier = { status: 'sent' | 'failed' | 'skipped'; reason: string | null; message: boolean };
const KINDS: [string, Earlier, boolean][] = [
  [
    'skipped send_expired with a message counts',
    { status: 'skipped', reason: 'send_expired', message: true },
    true,
  ],
  ['failed blocked counts', { status: 'failed', reason: 'blocked', message: true }, true],
  [
    'failed temporary does not count',
    { status: 'failed', reason: 'temporary', message: true },
    false,
  ],
  [
    'skipped send_expired without a message does not count',
    { status: 'skipped', reason: 'send_expired', message: false },
    false,
  ],
];
/** A cancelled campaign of account A holding decided recipients queued at the given times. */
async function decidedEarlier(
  list: { customer: string; conversation: string; at: number; kind: Earlier }[],
): Promise<string> {
  const old = await w.create('ma');
  await w.force(old.id, 'cancelled');
  for (const r of list)
    await w.exec(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, status, reason_code, message_id, message_sent_at, queued_at, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::uuid,
         CASE WHEN $9::uuid IS NULL THEN NULL ELSE $10::timestamptz END, $10::timestamptz, now())`,
      [
        uuidv7(),
        w.tenant,
        old.id,
        w.accA,
        r.customer,
        r.conversation,
        r.kind.status,
        r.kind.reason,
        r.kind.message ? uuidv7() : null,
        iso(r.at),
      ],
    );
  return old.id;
}
/** Moves the rows of `campaignId` out of every quota window, so later cases do not see them. */
const ageOut = (campaignId: string) =>
  w.exec(
    `UPDATE campaign_recipients SET queued_at = now() - interval '30 days' WHERE campaign_id = $1`,
    [campaignId],
  );

it.each(KINDS)('weekly cap: an earlier recipient %s', async (_name, kind, counts) => {
  const day = freshDay();
  const x = await customer(day);
  // The weekly cap is 2: one sent send plus one of `kind` reach it only when `kind` counts.
  // A campaign holds one recipient per customer, so they sit in two earlier campaigns.
  const olds = [
    await decidedEarlier([
      {
        customer: x.id,
        conversation: x.conversation,
        at: NOW - 4 * DAY_MS,
        kind: { status: 'sent', reason: null, message: true },
      },
    ]),
    await decidedEarlier([
      { customer: x.id, conversation: x.conversation, at: NOW - 3 * DAY_MS, kind },
    ]),
  ];
  try {
    const c = await scheduled(day.filter);
    await run(c.id);
    expect((await recipients(c.id)).map((r) => [r.status, r.reason])).toEqual([
      counts ? ['skipped', 'frequency_cap'] : ['queued', null],
    ]);
  } finally {
    for (const old of olds) await ageOut(old);
  }
});

it.each(KINDS)(
  'not-yet-friend daily quota: an earlier recipient %s',
  async (_name, kind, counts) => {
    // 24 sent + 1 of `kind`, 2 to 14 hours ago (at most 2 per hour): 25 reach the daily quota.
    const earlier = await customers(freshDay(), 25);
    const old = await decidedEarlier(
      earlier.map((e, i) => ({
        customer: e.id,
        conversation: e.conversation,
        at: NOW - (2 * 60 + 30 * i) * MIN,
        kind: i === 0 ? kind : { status: 'sent', reason: null, message: true },
      })),
    );
    try {
      const day = freshDay();
      await customer(day);
      const c = await scheduled(day.filter);
      const delay = await run(c.id);
      if (counts) {
        expect(delay).toBe(10 * 60 * MIN);
        expect((await recipients(c.id)).map((r) => r.status)).toEqual(['pending']);
      } else {
        expect((await recipients(c.id)).map((r) => r.status)).toEqual(['queued']);
      }
    } finally {
      await ageOut(old);
    }
  },
  60_000,
);

// S6-10c (decision 49): the tick sees the removed account before feeding anyone and pauses the
// campaign channel_down; its recipient stays pending (never sent).
it('pauses channel_down on a removed account, with no job', async () => {
  const day = freshDay();
  const x = await customer(day);
  const c = await snapshotted(day);
  await w.exec(
    `UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped', removed_at = now()
     WHERE id = $1`,
    [w.accA],
  );
  expect(await run(c.id)).toBeNull();
  expect(await campaignStatus(c.id)).toBe('auto_paused');
  expect(await recipients(c.id)).toEqual([
    expect.objectContaining({ customer: x.id, status: 'pending' }),
  ]);
  expect(await sendJobs(c.id)).toEqual([]);
});
