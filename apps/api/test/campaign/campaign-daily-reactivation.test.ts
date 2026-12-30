// S7-09b: real Postgres/RLS through campaign.tick and campaign.dispatch; no live channel.
import { campaignTickSlot, localDateTimeToUtcMs, utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { enrollDaily } from '../../src/modules/campaign/campaign-daily.repository.js';
import { scanDailySources } from '../../src/modules/campaign/campaign-daily.scan.js';
import { createCampaignDispatchHandlers } from '../../src/modules/campaign/campaign-dispatch.job.js';
import { prepareCampaignSend } from '../../src/modules/campaign/campaign-send.repository.js';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import '../support/no-stranger-gap.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const DAY = 86_400_000;
const NOW = localDateTimeToUtcMs(utcMsToLocal(Date.now()).date, 10 * 60);
const iso = (ms: number) => new Date(ms).toISOString();
const RULES = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 20,
};
let w: Awaited<ReturnType<typeof transitionWorld>>;
const service = uuidv7();
beforeAll(async () => {
  w = await transitionWorld();
  await w.exec(
    `INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES ($1, $2, 'Tái kích hoạt', 60)`,
    [service, w.tenant],
  );
  for (const branch of [w.A, w.B]) {
    await w.exec(
      `INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)`,
      [w.tenant, branch, service],
    );
    await w.exec(
      `INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES ($1, $2, $3)`,
      [w.tenant, branch, w.actors.sa.userId],
    );
  }
}, 60_000);
afterAll(async () => {
  await w?.close();
});
beforeEach(async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
    pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running', 'paused')`);
  await w.exec(`UPDATE campaign_recipients SET status = 'skipped', reason_code = 'campaign_cancelled',
    decided_at = now() WHERE status IN ('pending', 'queued') AND message_id IS NULL`);
  // Previous test customers no longer have a completed visit eligible for the next campaign.
  await w.exec(`UPDATE appointments SET status = 'cancelled' WHERE status = 'completed'`);
  await w.exec(
    `UPDATE tenants SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb),
      '{campaign}', $2::jsonb) WHERE id = $1`,
    [w.tenant, JSON.stringify(RULES)],
  );
});

async function campaign(filter?: unknown, filterVersion = 1) {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name,
      status, template, trigger, steps, starts_at, ends_at, created_by, filter_snapshot,
      filter_version, rules_snapshot, approved_by, approved_at, edited_since_approval)
    VALUES ($1, $2, $3, $4, 'reactivation', 'Tái kích hoạt', 'running', NULL,
      '{"type":"reactivation","inactiveDays":60}'::jsonb,
      '[{"delayDays":0,"template":"Hẹn gặp {ten_khach}"}]'::jsonb,
      $5, $6, $7, $8::jsonb, $9, $10::jsonb, $7, $5, false)`,
    [
      id,
      w.tenant,
      w.A,
      w.accA,
      iso(NOW - DAY),
      iso(NOW + 30 * DAY),
      w.actors.owner.userId,
      filter === undefined ? null : JSON.stringify(filter),
      filter === undefined ? null : filterVersion,
      JSON.stringify(RULES),
    ],
  );
  return id;
}
async function person(account: string | null = w.accA) {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO customers (id, tenant_id, source)
    VALUES ($1, $2, 'manual')`,
    [id, w.tenant],
  );
  if (account !== null) {
    const conversation = uuidv7();
    await w.exec(
      `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES ($1, $2, $3, $4, $5, 'user', $6, 'done', now(), now(), gen_random_uuid())`,
      [conversation, w.tenant, account === w.accB ? w.B : w.A, account, id, conversation],
    );
  }
  return id;
}
async function appointment(
  customer: string,
  status: string,
  startsAt: number,
  createdAt: number | null = startsAt - DAY,
  branch = w.A,
) {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by, created_at,
      proposed_starts_at, proposed_ends_at, proposed_expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, 'staff', $10,
      coalesce($11::timestamptz, clock_timestamp()), $12, $13, $14)`,
    [
      id,
      w.tenant,
      customer,
      branch,
      service,
      w.actors.sa.userId,
      iso(startsAt),
      iso(startsAt + 3_600_000),
      status,
      w.actors.owner.userId,
      createdAt === null ? null : iso(createdAt),
      status === 'proposed' ? iso(NOW + DAY) : null,
      status === 'proposed' ? iso(NOW + DAY + 3_600_000) : null,
      status === 'proposed' ? iso(NOW + 3_600_000) : null,
    ],
  );
  if (status === 'completed')
    await w.exec(
      `INSERT INTO appointment_status_history (id, tenant_id, appointment_id,
        from_status, to_status, actor_kind, created_at)
      VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4)`,
      [uuidv7(), w.tenant, id, iso(startsAt + 3_600_000)],
    );
  return id;
}
const completed = (customer: string, days = 90, branch = w.A) =>
  appointment(customer, 'completed', NOW - days * DAY - 3_600_000, undefined, branch);
class Delayed extends Error {}
const jobContext = (tenantId = w.tenant) => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Delayed();
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
async function tick(id: string, now = NOW, tenantId = w.tenant) {
  const runner = createCampaignTickHandlers({ now: () => now })['campaign.tick']![1] as JobRunner;
  await runner.run(
    { campaignId: id, version: 1, slot: campaignTickSlot(now) },
    jobContext(tenantId),
  );
}
async function dispatch(id: string, now = NOW) {
  const runner = createCampaignDispatchHandlers({ now: () => now })[
    'campaign.dispatch'
  ]![1] as JobRunner;
  try {
    await runner.run({ campaignId: id }, jobContext());
  } catch (error) {
    if (!(error instanceof Delayed)) throw error;
  }
}
const enrollments = (id: string) =>
  w.rows(sql`SELECT customer_id::text AS customer, status,
    source_key AS source, trigger_type AS trigger, stop_reason AS reason,
    (extract(epoch FROM anchor_at) * 1000)::float8 AS anchor
  FROM campaign_enrollments WHERE campaign_id = ${id}::uuid`);
const recipients = (id: string) =>
  w.rows(sql`SELECT status, reason_code AS reason, step_no AS step,
    (extract(epoch FROM due_at) * 1000)::float8 AS due
  FROM campaign_recipients WHERE campaign_id = ${id}::uuid`);

it('enrolls a customer whose last completed visit is 61 days old', async () => {
  const id = await campaign();
  const customer = await person();
  await completed(customer, 61);
  await tick(id);
  expect(await enrollments(id)).toEqual([
    {
      customer,
      status: 'active',
      source: 'customer',
      trigger: 'reactivation',
      reason: null,
      anchor: NOW,
    },
  ]);
  expect(await recipients(id)).toEqual([{ status: 'pending', reason: null, step: 1, due: NOW }]);
});

it.each([59, null])('does not enroll with last completed visit %s days ago', async (days) => {
  const id = await campaign();
  const customer = await person();
  if (days !== null) await completed(customer, days);
  await tick(id);
  expect(await enrollments(id)).toEqual([]);
});

it.each([
  ['confirmed', 1],
  ['pending', 1],
  ['proposed', -7],
  ['checked_in', -7],
  ['in_progress', -7],
] as const)('does not enroll with a %s appointment at day %i', async (status, day) => {
  const id = await campaign();
  const customer = await person();
  await completed(customer);
  await appointment(customer, status, NOW + day * DAY);
  await tick(id);
  expect(await enrollments(id)).toEqual([]);
});

it('reads completed visits and blockers across every merge edge and branch', async () => {
  const id = await campaign();
  const kept = await person();
  const middle = await person(null);
  const merged = await person(null);
  await completed(merged, 90, w.B);
  await w.exec(`UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1`, [
    merged,
    middle,
  ]);
  await w.exec(`UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1`, [
    middle,
    kept,
  ]);
  const blocker = await appointment(merged, 'proposed', NOW - 7 * DAY);
  await tick(id);
  expect(await enrollments(id)).toEqual([]);
  await w.exec(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [blocker]);
  await tick(id);
  await tick(id);
  expect(await enrollments(id)).toMatchObject([{ customer: kept }]);
  expect(await recipients(id)).toHaveLength(1);
});

it('applies the snapshot tag filter before enrolling', async () => {
  const tag = uuidv7();
  await w.exec(
    `INSERT INTO customer_tag_defs (id, tenant_id, name, color) VALUES ($1, $2, $3, 'sky')`,
    [tag, w.tenant, `Thử ${tag}`],
  );
  const id = await campaign({ tagIdsAny: [tag] });
  const customer = await person();
  await completed(customer);
  await tick(id);
  expect(await enrollments(id)).toEqual([]);
  await w.exec(
    `INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
    VALUES ($1, $2, $3, $4)`,
    [w.tenant, customer, tag, w.actors.owner.userId],
  );
  await tick(id);
  expect(await enrollments(id)).toMatchObject([{ customer }]);
});

it('rechecks appointments and filter snapshots under the enrollment lock', async () => {
  const tag = uuidv7();
  await w.exec(
    `INSERT INTO customer_tag_defs (id, tenant_id, name, color) VALUES ($1, $2, $3, 'sky')`,
    [tag, w.tenant, `Thử ${tag}`],
  );
  const id = await campaign({ tagIdsAny: [tag] });
  const customer = await person();
  await completed(customer);
  const enroll = () =>
    withTenant(w.tenant, (tx) =>
      enrollDaily(tx, {
        campaignId: id,
        version: 1,
        customerId: customer,
        now: NOW,
      }),
    );
  expect(await enroll()).toBe('skip');
  await w.exec(
    `INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
    VALUES ($1, $2, $3, $4)`,
    [w.tenant, customer, tag, w.actors.owner.userId],
  );
  const blocker = await appointment(customer, 'confirmed', NOW + DAY);
  expect(await enroll()).toBe('skip');
  await w.exec(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [blocker]);
  expect(await enroll()).toBe('enrolled');
});

it('ignores missing account threads and unsupported filter versions', async () => {
  const id = await campaign();
  await completed(await person(null));
  await completed(await person(w.accB));
  await tick(id);
  expect(await enrollments(id)).toEqual([]);
  const invalid = await campaign({}, 999);
  await completed(await person());
  await tick(invalid);
  expect(await enrollments(invalid)).toEqual([]);
});

it('evaluates each chunk of at most 200 customers in its own tenant transaction', async () => {
  const tag = uuidv7();
  await w.exec(
    `INSERT INTO customer_tag_defs (id, tenant_id, name, color) VALUES ($1, $2, $3, 'sky')`,
    [tag, w.tenant, `Thử ${tag}`],
  );
  const id = await campaign({ tagIdsAny: [tag] });
  const ids = Array.from({ length: 201 }, () => uuidv7()).sort();
  await w.exec(
    `WITH people AS (
      INSERT INTO customers (id, tenant_id, source)
      SELECT id, $1, 'manual' FROM unnest($3::uuid[]) p(id) RETURNING id
    ), tags AS (
      INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
      SELECT $1, id, $4, $5 FROM people
    ) INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
        thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      SELECT t.id, $1, $2, $6, p.id, 'user', p.id::text, 'done', now(), now(), gen_random_uuid()
      FROM people p JOIN unnest($3::uuid[], $7::uuid[]) t(customer, id) ON t.customer = p.id`,
    [w.tenant, w.A, ids, tag, w.actors.owner.userId, w.accA, ids.map(() => uuidv7())],
  );
  await completed(ids[200]!);
  const base = jobContext();
  let transactions = 0;
  await scanDailySources(
    {
      ...base,
      inTenant: <T>(fn: (tx: Tx) => Promise<T>) => {
        transactions += 1;
        return base.inTenant(fn);
      },
    },
    { campaignId: id, version: 1, until: NOW + 3_600_000, now: () => NOW },
  );
  // Context + pool + two appointment batches + one eligible customer's locked recheck.
  expect(transactions).toBe(5);
  expect(await enrollments(id)).toMatchObject([{ customer: ids[200] }]);
});

it('deduplicates repeated and concurrent ticks and never reenrolls a completed customer', async () => {
  const id = await campaign();
  await completed(await person());
  await Promise.all([tick(id), tick(id)]);
  await tick(id);
  expect(await enrollments(id)).toHaveLength(1);
  expect(await recipients(id)).toHaveLength(1);
  await dispatch(id);
  await w.exec(
    `UPDATE campaign_recipients SET status = 'sent', message_id = $2,
    message_sent_at = now(), decided_at = now() WHERE campaign_id = $1`,
    [id, uuidv7()],
  );
  await dispatch(id);
  expect(await enrollments(id)).toMatchObject([{ status: 'completed' }]);
  await tick(id, NOW + DAY);
  expect(await enrollments(id)).toHaveLength(1);
});

it('caps reactivation enrollments at 5000 per VN day and resumes the next day', async () => {
  const id = await campaign();
  const customer = await person();
  await completed(customer);
  const people = Array.from({ length: 5000 }, () => uuidv7());
  await w.exec(
    `WITH batch AS (
      SELECT * FROM unnest($3::uuid[], $4::uuid[]) b(customer, enrollment)
    ), people AS (
      INSERT INTO customers (id, tenant_id, source)
      SELECT customer, $1, 'manual' FROM batch RETURNING id
    ) INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id,
        source_key, trigger_type, anchor_at, created_at)
      SELECT b.enrollment, $1, $2, p.id, 'customer', 'reactivation', $5, $5
      FROM batch b JOIN people p ON p.id = b.customer`,
    [w.tenant, id, people, people.map(() => uuidv7()), iso(NOW)],
  );
  await tick(id);
  expect(await enrollments(id)).toHaveLength(5000);
  expect(await recipients(id)).toEqual([]);
  await tick(id, NOW + DAY);
  expect(await enrollments(id)).toHaveLength(5001);
  expect(await recipients(id)).toEqual([
    { status: 'pending', reason: null, step: 1, due: NOW + DAY },
  ]);
}, 180_000);

it.each([false, true])('skips rebooked at the feed (merged profile: %s)', async (merged) => {
  const id = await campaign();
  const customer = await person();
  await completed(customer);
  // Seed independently of the scan so this regression isolates the missing feed guard.
  await withTenant(w.tenant, (tx) =>
    tx.execute(sql`WITH enrollment AS (
      INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id,
        source_key, trigger_type, anchor_at)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${id}::uuid,
        ${customer}::uuid, 'customer', 'reactivation', ${iso(NOW)}::timestamptz)
      RETURNING id
    ) INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
        customer_id, enrollment_id, step_no, due_at, status)
      SELECT ${uuidv7()}, current_setting('app.tenant_id')::uuid, ${id}::uuid,
        ${w.accA}::uuid, ${customer}::uuid, id, 1, ${iso(NOW)}::timestamptz, 'pending'
      FROM enrollment`),
  );
  let booked = customer;
  if (merged) {
    booked = await person(null);
    const middle = await person(null);
    await w.exec(`UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1`, [
      booked,
      middle,
    ]);
    await w.exec(`UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1`, [
      middle,
      customer,
    ]);
  }
  await appointment(booked, 'cancelled', NOW + DAY, null);
  await dispatch(id);
  expect(await enrollments(id)).toMatchObject([{ status: 'stopped', reason: 'rebooked' }]);
  expect(await recipients(id)).toMatchObject([{ status: 'skipped', reason: 'rebooked' }]);
  expect(
    await w.rows(sql`SELECT id FROM outbox_events WHERE payload->>'type' = 'campaign.send'
    AND payload->'data'->>'recipientId' IN (
      SELECT id::text FROM campaign_recipients WHERE campaign_id = ${id}::uuid)`),
  ).toEqual([]);
});

it.each([-1, 0, 1])(
  'uses appointment creation time at enrollment %+i ms as the rebooking cutoff',
  async (offset) => {
    const id = await campaign();
    const customer = await person();
    await completed(customer);
    await tick(id);
    const visit = await appointment(customer, 'cancelled', NOW + DAY, null);
    await w.exec(
      `UPDATE appointments SET created_at = e.created_at + $3 * interval '1 millisecond'
    FROM campaign_enrollments e WHERE appointments.id = $1 AND e.campaign_id = $2`,
      [visit, id, offset],
    );
    await dispatch(id);
    expect(await enrollments(id)).toMatchObject([
      { status: offset < 0 ? 'active' : 'stopped', reason: offset < 0 ? null : 'rebooked' },
    ]);
    expect(await recipients(id)).toMatchObject([
      { status: offset < 0 ? 'queued' : 'skipped', reason: offset < 0 ? null : 'rebooked' },
    ]);
  },
);

it.each([false, true])(
  'rechecks bookings when preparing a queued send (checkOnly: %s)',
  async (checkOnly) => {
    const id = await campaign();
    const customer = await person();
    await completed(customer);
    await tick(id);
    await dispatch(id);
    expect(await recipients(id)).toMatchObject([{ status: 'queued' }]);
    const [r] = await w.rows<{ id: string }>(sql`SELECT id::text AS id
    FROM campaign_recipients WHERE campaign_id = ${id}::uuid`);
    await appointment(customer, 'cancelled', NOW + DAY, null);
    expect(
      await withTenant(w.tenant, (tx) =>
        prepareCampaignSend(tx, {
          recipientId: r!.id,
          accountId: w.accA,
          now: NOW,
          checkOnly,
        }),
      ),
    ).toEqual({ kind: 'dropped' });
    expect(await enrollments(id)).toMatchObject([{ status: 'stopped', reason: 'rebooked' }]);
    expect(await recipients(id)).toMatchObject([{ status: 'skipped', reason: 'rebooked' }]);
    expect(
      await w.rows(sql`SELECT id FROM messages WHERE conversation_id IN (
    SELECT id FROM conversations WHERE customer_id = ${customer}::uuid)`),
    ).toEqual([]);
  },
);

it('enrolls 3000 eligible customers in batches and feeds at most 20 waiting sends', async () => {
  const id = await campaign();
  const ids = Array.from({ length: 3000 }, () => uuidv7());
  await w.exec(
    `WITH batch AS (
      SELECT * FROM unnest($4::uuid[], $5::uuid[], $6::uuid[], $7::uuid[])
        b(customer, conversation, appointment, history)
    ), people AS (
      INSERT INTO customers (id, tenant_id, source)
      SELECT customer, $1, 'manual' FROM batch RETURNING id
    ), threads AS (
      INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
        thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      SELECT b.conversation, $1, $2, $3, p.id, 'user', p.id::text, 'done', now(), now(), gen_random_uuid()
      FROM batch b JOIN people p ON p.id = b.customer
    ), visits AS (
      INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
        performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by, created_at)
      SELECT b.appointment, $1, p.id, $2, $8, $9, $11::timestamptz - interval '1 hour',
        $11, $11, 'completed', 'staff', $10, $11::timestamptz - interval '1 day'
      FROM batch b JOIN people p ON p.id = b.customer RETURNING id
    ) INSERT INTO appointment_status_history (id, tenant_id, appointment_id,
        from_status, to_status, actor_kind, created_at)
      SELECT b.history, $1, v.id, 'in_progress', 'completed', 'system', $11
      FROM batch b JOIN visits v ON v.id = b.appointment`,
    [
      w.tenant,
      w.A,
      w.accA,
      ids,
      ids.map(() => uuidv7()),
      ids.map(() => uuidv7()),
      ids.map(() => uuidv7()),
      service,
      w.actors.sa.userId,
      w.actors.owner.userId,
      iso(NOW - 90 * DAY),
    ],
  );
  await tick(id);
  expect(await enrollments(id)).toHaveLength(3000);
  expect(await recipients(id)).toHaveLength(3000);
  expect((await recipients(id)).every((r) => r.status === 'pending' && r.step === 1)).toBe(true);
  await dispatch(id);
  const counts = await w.rows<{ queued: number; pending: number }>(sql`SELECT
      count(*) FILTER (WHERE status = 'queued' AND message_id IS NULL)::int AS queued,
      count(*) FILTER (WHERE status = 'pending')::int AS pending
    FROM campaign_recipients WHERE channel_account_id = ${w.accA}::uuid AND campaign_id = ${id}::uuid`);
  expect(counts[0]!.queued).toBeGreaterThan(0);
  expect(counts[0]!.queued).toBeLessThanOrEqual(20);
  expect(counts[0]!.pending).toBe(3000 - counts[0]!.queued);
}, 180_000);

it('isolates an eligible tenant B customer and rejects a tenant B tick for tenant A', async () => {
  const id = await campaign();
  const customer = await person();
  await completed(customer);
  const foreign = uuidv7();
  const visit = uuidv7();
  await withTenant(w.otherTenant, async (tx) => {
    const account = await tx.execute<{ account: string; branch: string }>(sql`SELECT
      id::text AS account, branch_id::text AS branch FROM channel_accounts LIMIT 1`);
    const a = account.rows[0]!;
    const treatment = uuidv7();
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${treatment}, ${w.otherTenant}, 'Thử nghiệm', 60)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${w.otherTenant}, ${a.branch}, ${treatment})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${w.otherTenant}, ${a.branch}, ${w.actors.foreign.userId})`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${foreign}, ${w.otherTenant}, 'manual')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${uuidv7()}, ${w.otherTenant}, ${a.branch}, ${a.account}, ${foreign},
        'user', ${foreign}, 'done', now(), now(), ${uuidv7()})`);
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id,
        service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES (${visit}, ${w.otherTenant}, ${foreign}, ${a.branch}, ${treatment}, ${w.actors.foreign.userId},
        ${iso(NOW - 90 * DAY)}::timestamptz, ${iso(NOW - 90 * DAY + 3_600_000)}::timestamptz,
        ${iso(NOW - 90 * DAY + 3_600_000)}::timestamptz, 'completed', 'staff', ${w.actors.foreign.userId})`);
  });
  await asOwnerTenant(w.otherTenant, (client) =>
    client.query(
      `INSERT INTO appointment_status_history
    (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
    VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4)`,
      [uuidv7(), w.otherTenant, visit, iso(NOW - 90 * DAY)],
    ),
  );
  await tick(id, NOW, w.otherTenant);
  expect(await enrollments(id)).toEqual([]);
  await tick(id);
  expect(await enrollments(id)).toMatchObject([{ customer }]);
  expect(
    await withTenant(
      w.otherTenant,
      async (tx) =>
        (
          await tx.execute(sql`SELECT id
    FROM campaign_enrollments WHERE customer_id = ${foreign}::uuid OR campaign_id = ${id}::uuid`)
        ).rows,
    ),
  ).toEqual([]);
});
