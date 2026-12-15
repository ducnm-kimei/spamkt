// S7-09c: real Postgres/RLS, baseline chunks followed by per-customer segment entries.
import { campaignTickSlot, localDateTimeToUtcMs, utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  enrollDaily,
  writeBaselineChunk,
} from '../../src/modules/campaign/campaign-daily.repository.js';
import { scanDailySources } from '../../src/modules/campaign/campaign-daily.scan.js';
import { activateContinuous } from '../../src/modules/campaign/campaign-schedule.repository.js';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { codeOf, json } from '../support/session-http.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const DAY = 86_400_000;
const NOW = localDateTimeToUtcMs(utcMsToLocal(Date.now()).date, 10 * 60);
const iso = (ms: number) => new Date(ms).toISOString();
let w: Awaited<ReturnType<typeof transitionWorld>>;
let tag: string;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});
beforeEach(async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
    pause_reason = NULL, paused_at = NULL WHERE status IN ('running', 'paused', 'scheduled')`);
  tag = uuidv7();
  await w.exec(
    `INSERT INTO customer_tag_defs (id, tenant_id, name, color)
    VALUES ($1, $2, $3, 'sky')`,
    [tag, w.tenant, `Segment ${tag.slice(-12)}`],
  );
  await w.exec(`UPDATE segments SET filter = $2::jsonb, filter_version = 1 WHERE id = $1`, [
    w.segA,
    JSON.stringify({ tagIdsAny: [tag] }),
  ]);
});

async function campaign(delayDays = 0, snapshot?: { filter: object; version: number }) {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind,
      name, status, segment_id, trigger, steps, starts_at, ends_at, created_by,
      filter_snapshot, filter_version, rules_snapshot, approved_by, approved_at,
      edited_since_approval)
    VALUES ($1, $2, $3, $4, 'drip', 'Vào nhóm', 'running', $5,
      '{"type":"segment_entry"}'::jsonb, $6::jsonb, $7, $8, $9, $10::jsonb, $11,
      '{}'::jsonb, $9, $7, false)`,
    [
      id,
      w.tenant,
      w.A,
      w.accA,
      w.segA,
      JSON.stringify([
        { delayDays, template: 'Chào {ten_khach}' },
        { delayDays: 1, template: 'Hẹn gặp tại {co_so}' },
      ]),
      iso(NOW - DAY),
      iso(NOW + 30 * DAY),
      w.actors.owner.userId,
      JSON.stringify(snapshot?.filter ?? { tagIdsAny: [tag] }),
      snapshot?.version ?? 1,
    ],
  );
  return id;
}
async function addTag(customer: string) {
  await w.exec(
    `INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
    VALUES ($1, $2, $3, $4)`,
    [w.tenant, customer, tag, w.actors.owner.userId],
  );
}
async function thread(customer: string, account = w.accA) {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at)
    VALUES ($1, $2, $3, $4, $5, 'user', $6, 'done', now(), now())`,
    [id, w.tenant, account === w.accB ? w.B : w.A, account, customer, `segment-${id}`],
  );
}
async function person(account: string | null = w.accA, tagged = true) {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO customers (id, tenant_id, source)
    VALUES ($1, $2, 'manual')`,
    [id, w.tenant],
  );
  if (tagged) await addTag(id);
  if (account !== null) await thread(id, account);
  return id;
}
const jobContext = (tenantId = w.tenant) => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
async function tick(campaignId: string, now = NOW, version = 1, tenantId = w.tenant) {
  const runner = createCampaignTickHandlers({ now: () => now })['campaign.tick']![1] as JobRunner;
  await runner.run({ campaignId, version, slot: campaignTickSlot(now) }, jobContext(tenantId));
}
const enrollments = (id: string) =>
  w.rows(sql`SELECT customer_id::text AS customer,
  status, stop_reason AS reason, source_key AS source, trigger_type AS trigger,
  ended_at IS NOT NULL AS ended,
  (extract(epoch FROM anchor_at) * 1000)::float8 AS anchor
  FROM campaign_enrollments WHERE campaign_id = ${id}::uuid`);
const recipients = (id: string) =>
  w.rows(sql`SELECT customer_id::text AS customer,
  status, step_no AS step, conversation_id::text AS conversation,
  (extract(epoch FROM due_at) * 1000)::float8 AS due
  FROM campaign_recipients WHERE campaign_id = ${id}::uuid`);
const state = async (id: string) =>
  (
    await w.rows(sql`SELECT version,
  segment_baseline_at IS NOT NULL AS baseline FROM campaigns WHERE id = ${id}::uuid`)
  )[0]!;
async function initialMembers(id: string) {
  const members = [await person(), await person(), await person(null)];
  await tick(id);
  return members;
}

it('baselines every matching non-merged customer, including those without a thread', async () => {
  const id = await campaign();
  const members = [await person(), await person(), await person(null)];
  const merged = await person(null);
  await w.exec(`UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1`, [
    merged,
    members[0],
  ]);
  await tick(id);
  const rows = await enrollments(id);
  expect(rows).toHaveLength(3); // RED before S7-09c: no segment baseline is written.
  expect(rows.map((r) => r.customer).sort()).toEqual([...members].sort());
  for (const row of rows)
    expect(row).toMatchObject({
      status: 'excluded',
      reason: 'baseline',
      source: 'customer',
      trigger: 'segment_entry',
      ended: true,
    });
  expect(await recipients(id)).toEqual([]);
  expect(await state(id)).toEqual({ version: 1, baseline: true });
  await thread(members[2]!);
  await tick(id, NOW + 3_600_000);
  expect(await enrollments(id)).toHaveLength(3);
  expect(await recipients(id)).toEqual([]);
});

it.each([0, 2])(
  'enrolls a later tag match once with a step-one delay of %i days',
  async (delayDays) => {
    const id = await campaign(delayDays);
    await initialMembers(id);
    const customer = await person(w.accA, false);
    await tick(id, NOW + 3_600_000);
    expect((await enrollments(id)).filter((r) => r.status === 'active')).toEqual([]);
    await addTag(customer);
    const now = NOW + 2 * 3_600_000;
    await tick(id, now);
    expect((await enrollments(id)).filter((r) => r.status === 'active')).toEqual([
      {
        customer,
        status: 'active',
        reason: null,
        source: 'customer',
        trigger: 'segment_entry',
        ended: false,
        anchor: now,
      },
    ]);
    expect(await recipients(id)).toEqual([
      {
        customer,
        status: 'pending',
        step: 1,
        conversation: null,
        due: now + delayDays * DAY,
      },
    ]);
  },
);

it('requires a user thread on the sending account after the baseline', async () => {
  const id = await campaign();
  await initialMembers(id);
  const customer = await person(null);
  await person(w.accB);
  await tick(id, NOW + 3_600_000);
  expect((await enrollments(id)).filter((r) => r.status === 'active')).toEqual([]);
  await thread(customer);
  await tick(id, NOW + 2 * 3_600_000);
  expect((await enrollments(id)).filter((r) => r.status === 'active')).toMatchObject([
    { customer },
  ]);
});

it('deduplicates both baseline rows and entries across repeated and concurrent ticks', async () => {
  const id = await campaign();
  await person();
  await person(null);
  await Promise.all([tick(id), tick(id)]);
  const customer = await person();
  await Promise.all([tick(id, NOW + 3_600_000), tick(id, NOW + 3_600_000)]);
  await tick(id, NOW + 3_600_000);
  expect(await enrollments(id)).toHaveLength(3);
  expect((await enrollments(id)).filter((r) => r.status === 'active')).toMatchObject([
    { customer },
  ]);
  expect(await recipients(id)).toHaveLength(1);
});

it('continues a partially committed baseline before enrolling later entries', async () => {
  const id = await campaign();
  const members = [await person(), await person(), await person(null)];
  await w.exec(
    `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id,
      source_key, trigger_type, anchor_at, status, stop_reason, ended_at)
    VALUES ($1, $2, $3, $4, 'customer', 'segment_entry', now(), 'excluded', 'baseline', now())`,
    [uuidv7(), w.tenant, id, members[0]],
  );
  await tick(id);
  expect(await enrollments(id)).toHaveLength(3);
  expect((await enrollments(id)).every((r) => r.reason === 'baseline')).toBe(true);
  expect(await recipients(id)).toEqual([]);
  const customer = await person();
  await tick(id, NOW + 3_600_000);
  expect((await enrollments(id)).filter((r) => r.status === 'active')).toMatchObject([
    { customer },
  ]);
});

it('continues to entries in the same scan after completing an empty baseline', async () => {
  const id = await campaign();
  const customer = await person(w.accA, false);
  const base = jobContext();
  let tagged = false;
  const job = {
    ...base,
    inTenant: async <T>(fn: (tx: Tx) => Promise<T>) => {
      const result = await base.inTenant(fn);
      if (!tagged && (await state(id)).baseline === true) {
        await addTag(customer);
        tagged = true;
      }
      return result;
    },
  };
  await scanDailySources(job, { campaignId: id, version: 1, until: NOW + 1000, now: () => NOW });
  expect(await enrollments(id)).toMatchObject([{ customer, status: 'active', anchor: NOW }]);
  expect(await recipients(id)).toMatchObject([{ customer, step: 1, due: NOW }]);
});

it('commits at most 500 baseline rows per transaction and leaves an interrupted baseline unset', async () => {
  const id = await campaign();
  const ids = Array.from({ length: 501 }, () => uuidv7());
  await w.exec(
    `WITH people AS (
    INSERT INTO customers (id, tenant_id, source)
    SELECT u.id, $1, 'manual' FROM unnest($2::uuid[]) u(id) RETURNING id
  ) INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
    SELECT $1, id, $3, $4 FROM people`,
    [w.tenant, ids, tag, w.actors.owner.userId],
  );
  const base = jobContext();
  let now = NOW;
  const counts: number[] = [];
  const job = {
    ...base,
    inTenant: async <T>(fn: (tx: Tx) => Promise<T>) => {
      const result = await base.inTenant(fn);
      const count = (await enrollments(id)).length;
      counts.push(count);
      if (count > 0) now = NOW + 1000;
      return result;
    },
  };
  await scanDailySources(job, { campaignId: id, version: 1, until: NOW + 1000, now: () => now });
  expect(counts).toContain(500);
  expect(await enrollments(id)).toHaveLength(500);
  expect(await state(id)).toMatchObject({ baseline: false });
  expect(await recipients(id)).toEqual([]);
  await tick(id, NOW + 3_600_000);
  expect(await enrollments(id)).toHaveLength(501);
  expect(await state(id)).toEqual({ version: 1, baseline: true });
}, 30_000);

it('starts a fresh baseline on resume and excludes customers tagged while paused', async () => {
  const id = await campaign();
  await initialMembers(id);
  await person(null);
  await tick(id, NOW + 3_600_000);
  expect(codeOf(await w.call('owner', 'POST', `/campaigns/${id}/pause`, { version: 1 }))).toBe(
    '200',
  );
  const fifth = await person();
  const resumed = await withTenant(w.tenant, (tx) =>
    activateContinuous(tx, new AuditWriter(), {
      campaignId: id,
      version: 2,
      entry: 'resume',
      actorUserId: w.actors.owner.userId,
    }),
  );
  expect(resumed).toMatchObject({ status: 'running', version: 3, segmentBaselineAt: null });
  await tick(id, NOW + 2 * 3_600_000, 1);
  expect((await enrollments(id)).some((r) => r.customer === fifth)).toBe(false);
  await tick(id, NOW + 2 * 3_600_000, resumed.version);
  expect((await enrollments(id)).find((r) => r.customer === fifth)).toMatchObject({
    status: 'excluded',
    reason: 'baseline',
  });
  expect(await enrollments(id)).toHaveLength(5);
  expect((await enrollments(id)).filter((r) => r.status === 'active')).toEqual([]);
  expect(await recipients(id)).toEqual([]);
});

it('hides baseline rows on the existing enrollment HTTP route with an active positive control', async () => {
  const id = await campaign();
  await initialMembers(id);
  const customer = await person();
  await tick(id, NOW + 3_600_000);
  const reply = await w.call('owner', 'GET', `/campaigns/${id}/enrollments`);
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text)).toMatchObject({
    items: [{ customerId: customer, status: 'active' }],
    nextCursor: null,
  });
  expect((json(reply.text) as { items: unknown[] }).items).toHaveLength(1);
});

it('rejects removing the filter snapshot of an approved segment campaign', async () => {
  const id = await campaign();
  const customer = await person();
  await expect(
    w.exec(`UPDATE campaigns SET filter_snapshot = NULL, filter_version = NULL WHERE id = $1`, [
      id,
    ]),
  ).rejects.toMatchObject({ code: '23514', constraint: 'campaigns_approved' });
  await tick(id);
  expect(await enrollments(id)).toMatchObject([
    { customer, status: 'excluded', reason: 'baseline' },
  ]);
  expect(await recipients(id)).toEqual([]);
});

it.each(['invalid_filter', 'baseline_pending'] as const)(
  'fails closed for %s, including a direct enrollment attempt',
  async (mode) => {
    const id = await campaign();
    const customer = await person();
    if (mode === 'invalid_filter')
      await w.exec(`UPDATE campaigns SET filter_version = 999 WHERE id = $1`, [id]);
    expect(
      await withTenant(w.tenant, (tx) =>
        enrollDaily(tx, { campaignId: id, version: 1, customerId: customer, now: NOW }),
      ),
    ).toBe('skip');
    if (mode !== 'baseline_pending') await tick(id);
    expect(await enrollments(id)).toEqual([]);
    expect(await state(id)).toMatchObject({ baseline: false });
  },
);

it('rechecks the approved filter under the customer lock for later entries', async () => {
  const id = await campaign();
  await initialMembers(id);
  const customer = await person(w.accA, false);
  expect(
    await withTenant(w.tenant, (tx) =>
      enrollDaily(tx, {
        campaignId: id,
        version: 1,
        customerId: customer,
        now: NOW,
      }),
    ),
  ).toBe('skip');
  expect(await recipients(id)).toEqual([]);
});

it('stops stale baseline chunks and does not write after another scan marked the baseline', async () => {
  const id = await campaign();
  const customer = await person();
  const chunk = (version: number) =>
    withTenant(w.tenant, (tx) =>
      writeBaselineChunk(tx, { campaignId: id, version, ids: [customer] }),
    );
  expect(await chunk(2)).toBe('stopped');
  expect(await enrollments(id)).toEqual([]);
  await tick(id);
  expect(await chunk(1)).toBe('done');
  await w.exec(
    `UPDATE campaigns SET status = 'paused', pause_reason = 'manual', paused_at = now() WHERE id = $1`,
    [id],
  );
  expect(await chunk(1)).toBe('stopped');
  expect(await enrollments(id)).toHaveLength(1);
});

it('leaves tagged tenant B customers untouched and cannot scan tenant A from tenant B', async () => {
  const id = await campaign();
  await person();
  const foreign = uuidv7();
  await withTenant(w.otherTenant, async (tx) => {
    const foreignTag = uuidv7();
    await tx.execute(sql`INSERT INTO customer_tag_defs (id, tenant_id, name, color)
      VALUES (${foreignTag}, current_setting('app.tenant_id')::uuid, 'Foreign tag', 'sky')`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      SELECT ${foreign}, current_setting('app.tenant_id')::uuid, 'manual' FROM branches LIMIT 1`);
    await tx.execute(sql`INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
      VALUES (current_setting('app.tenant_id')::uuid, ${foreign}, ${foreignTag}, ${w.actors.foreign.userId})`);
  });
  await tick(id, NOW, 1, w.otherTenant);
  expect(await enrollments(id)).toEqual([]);
  expect(await state(id)).toMatchObject({ baseline: false });
  await tick(id);
  expect(await enrollments(id)).toHaveLength(1);
  expect(
    await withTenant(
      w.otherTenant,
      async (tx) =>
        (
          await tx.execute(sql`SELECT id
    FROM campaign_enrollments WHERE customer_id = ${foreign}::uuid`)
        ).rows,
    ),
  ).toEqual([]);
});

// S18-06b: a v2 snapshot is parsed with its stored version, so the lists apply to the baseline
// and to every later entry.
it('v2 snapshot: an excluded customer never enters, later tag matches still do', async () => {
  const m = await person();
  const ex = await person(w.accA, false);
  const n = await person(w.accA, false);
  const id = await campaign(0, {
    filter: { tagIdsAny: [tag], excludeCustomerIds: [ex] },
    version: 2,
  });
  await tick(id);
  expect((await enrollments(id)).map((r) => r.customer)).toEqual([m]);
  await addTag(ex);
  await addTag(n);
  await tick(id, NOW + 3_600_000);
  const rows = await enrollments(id);
  expect(rows.map((r) => r.customer).sort()).toEqual([m, n].sort());
  expect(rows.find((r) => r.customer === m)).toMatchObject({
    status: 'excluded',
    reason: 'baseline',
  });
  expect(rows.find((r) => r.customer === n)).toMatchObject({ status: 'active' });
  expect(rows.some((r) => r.customer === ex)).toBe(false);
});

it('v2 snapshot: an included customer is part of the baseline', async () => {
  const i = await person(w.accA, false);
  const id = await campaign(0, {
    filter: { tagIdsAny: [tag], includeCustomerIds: [i] },
    version: 2,
  });
  const m = await person();
  await tick(id);
  const rows = await enrollments(id);
  expect(rows.map((r) => r.customer).sort()).toEqual([m, i].sort());
  for (const row of rows) expect(row).toMatchObject({ status: 'excluded', reason: 'baseline' });
});
