// S7-09a: real-Postgres birthday scans through campaign.tick; no live channel or queue consumer.
import { campaignTickSlot, localDateTimeToUtcMs, utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  DAILY_SCAN_BUDGET_MS,
  scanDailySources,
} from '../../src/modules/campaign/campaign-daily.scan.js';
import { createCampaignDispatchHandlers } from '../../src/modules/campaign/campaign-dispatch.job.js';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const DAY = 86_400_000;
const TODAY = utcMsToLocal(Date.now()).date;
const at = (hour: number, date = TODAY) => localDateTimeToUtcMs(date, hour * 60);
const iso = (ms: number) => new Date(ms).toISOString();
const birth = (date = TODAY) => `1992-${date.slice(5)}`;
const RULES = {
  sendWindowStart: '07:07',
  sendWindowEnd: '19:19',
  maxPerCustomer7d: 1,
  autoPauseErrorPct: 20,
};
// feedRules normalizes 07:07 to the platform minimum 08:00 (campaign-settings.ts).
const anchor = (date = TODAY) => localDateTimeToUtcMs(date, 8 * 60);
let w: Awaited<ReturnType<typeof transitionWorld>>;
let since: string;
let birthDates: string[];
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});
beforeEach(async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
    pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running', 'paused')`);
  await w.exec(`UPDATE campaign_recipients SET status = 'skipped', reason_code = 'campaign_cancelled',
    decided_at = now() WHERE status IN ('pending', 'queued') AND message_id IS NULL`);
  await w.exec(`UPDATE customers SET birth_date = NULL WHERE birth_date IS NOT NULL`);
  await w.exec(
    `UPDATE tenants SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb),
    '{campaign}', $2::jsonb) WHERE id = $1`,
    [w.tenant, JSON.stringify(RULES)],
  );
  since = (await w.rows<{ since: string }>(sql`SELECT clock_timestamp()::text AS since`))[0]!.since;
  birthDates = [];
});
afterEach(async () => {
  const events = await w.rows<{ value: string }>(sql`SELECT payload::text AS value
    FROM outbox_events WHERE created_at >= ${since}::timestamptz`);
  const audits = await w.rows<{ value: string }>(sql`SELECT to_jsonb(a)::text AS value
    FROM audit_logs a WHERE created_at >= ${since}::timestamptz`);
  expect(audits).toEqual([]);
  for (const row of [...events, ...audits]) {
    expect(row.value).not.toMatch(/birth/i);
    for (const date of birthDates) expect(row.value).not.toContain(date);
  }
});

async function campaign(
  options: {
    status?: 'running' | 'paused';
    endsAt?: number;
    filter?: unknown;
    filterVersion?: number;
    kind?: 'event' | 'drip';
    delayDays?: number;
  } = {},
): Promise<string> {
  const id = uuidv7();
  const steps = [{ delayDays: options.delayDays ?? 0, template: 'Chúc mừng {ten_khach}' }];
  if (options.kind === 'drip') steps.push({ delayDays: 1, template: 'Cảm ơn {ten_khach}' });
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name,
      status, segment_id, template, trigger, steps, starts_at, ends_at, created_by,
      filter_snapshot, filter_version, rules_snapshot, approved_by, approved_at,
      pause_reason, paused_at, edited_since_approval)
    VALUES ($1, $2, $3, $4, $5, 'Sinh nhật', $6, NULL, NULL, '{"type":"birthday"}'::jsonb,
      $7::jsonb, $8, $9, $10, $11::jsonb, $12, $13::jsonb, $10, $8,
      CASE WHEN $6 = 'paused' THEN 'manual' END,
      CASE WHEN $6 = 'paused' THEN now() END, false)`,
    [
      id,
      w.tenant,
      w.A,
      w.accA,
      options.kind ?? 'event',
      options.status ?? 'running',
      JSON.stringify(steps),
      iso(at(0) - DAY),
      iso(options.endsAt ?? at(0) + 30 * DAY),
      w.actors.owner.userId,
      options.filter === undefined ? null : JSON.stringify(options.filter),
      options.filter === undefined ? null : (options.filterVersion ?? 1),
      JSON.stringify(RULES),
    ],
  );
  return id;
}
async function person(date = birth(), account: string | null = w.accA): Promise<string> {
  const id = uuidv7();
  birthDates.push(date);
  await w.exec(
    `INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name, birth_date)
    VALUES ($1, $2, $3, 'manual', 'Khách thử nghiệm', $4::date)`,
    [id, w.tenant, w.A, date],
  );
  if (account !== null) {
    const thread = uuidv7();
    await w.exec(
      `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES ($1, $2, $3, $4, $5, 'user', $6, 'done', now(), now())`,
      [thread, w.tenant, account === w.accB ? w.B : w.A, account, id, `thr-${thread}`],
    );
  }
  return id;
}
class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
const jobContext = (tenantId: string) => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(tenantId, fn),
  delay: async (ms: number) => {
    throw new Delayed(ms);
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
async function runTick(
  id: string,
  now: number,
  tenantId = w.tenant,
  version = 1,
  slot = campaignTickSlot(now),
): Promise<void> {
  const runner = createCampaignTickHandlers({ now: () => now })['campaign.tick']![1] as JobRunner;
  await runner.run({ campaignId: id, version, slot }, jobContext(tenantId));
}
const enrollments = (id: string) =>
  w.rows(sql`SELECT customer_id::text AS customer,
    source_key AS "sourceKey", trigger_type AS "triggerType", status,
    (extract(epoch FROM anchor_at) * 1000)::float8 AS "anchorAt"
  FROM campaign_enrollments WHERE campaign_id = ${id}::uuid ORDER BY source_key`);
const recipients = (id: string) =>
  w.rows(sql`SELECT customer_id::text AS customer,
    step_no AS "stepNo", status, reason_code AS reason, conversation_id::text AS conversation,
    (extract(epoch FROM due_at) * 1000)::float8 AS "dueAt"
  FROM campaign_recipients WHERE campaign_id = ${id}::uuid`);

it('enrolls a customer whose birthday is today once, due at the effective window start', async () => {
  const id = await campaign();
  const customer = await person();
  await runTick(id, at(6));
  const rows = await enrollments(id);
  expect(rows).toHaveLength(1); // Red before S7-09a: the tick never scans (no enrollment).
  expect(rows).toEqual([
    {
      customer,
      sourceKey: `birthday:${TODAY.slice(0, 4)}`,
      triggerType: 'birthday',
      status: 'active',
      anchorAt: anchor(),
    },
  ]);
  expect(await recipients(id)).toEqual([
    { customer, stepNo: 1, status: 'pending', reason: null, conversation: null, dueAt: anchor() },
  ]);
});

it('deduplicates repeated and concurrent ticks by campaign, source year and customer', async () => {
  const id = await campaign();
  await person();
  await Promise.all([runTick(id, at(6)), runTick(id, at(6))]);
  await runTick(id, at(6));
  await runTick(id.toUpperCase(), at(10));
  expect(await enrollments(id)).toHaveLength(1);
  expect(await recipients(id)).toHaveLength(1);
});

it('a delayed 06:00 tick enrolls at 15:00 on the same VN day', async () => {
  const id = await campaign();
  await person();
  await runTick(id, at(15), w.tenant, 1, campaignTickSlot(at(6)));
  expect(await enrollments(id)).toHaveLength(1);
});

it.each([19 * 60 + 19, 20 * 60])(
  'does not enroll at or after the window end (%i minutes)',
  async (minutes) => {
    const id = await campaign();
    await person();
    await runTick(id, localDateTimeToUtcMs(TODAY, minutes));
    expect(await enrollments(id)).toEqual([]);
    expect(await recipients(id)).toEqual([]);
  },
);

it('does not catch up yesterday, or enroll without a user thread on the sending account', async () => {
  const id = await campaign();
  await person(birth(utcMsToLocal(at(6) - DAY).date));
  await person(birth(), null);
  await person(birth(), w.accB);
  // A group thread never links a customer (conversations_customer_matches_thread).
  await person(birth(), null);
  const group = uuidv7();
  await w.exec(
    `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, title, status, status_at, last_message_at)
    VALUES ($1, $2, $3, $4, NULL, 'group', $5, 'Nhóm', 'done', now(), now())`,
    [group, w.tenant, w.A, w.accA, `grp-${group}`],
  );
  await runTick(id, at(10));
  expect(await enrollments(id)).toEqual([]);
});

it('observes 29 February on 28 February only in a non-leap year', async () => {
  // 1990-02-29 is not a PostgreSQL date; use a valid leap birth year.
  const id = await campaign({ endsAt: at(0, '2027-03-30') });
  await person('1992-02-29');
  await runTick(id, at(10, '2027-02-28'));
  expect(await enrollments(id)).toMatchObject([
    { sourceKey: 'birthday:2027', anchorAt: anchor('2027-02-28') },
  ]);
  await w.exec(`UPDATE campaigns SET ends_at = $2 WHERE id = $1`, [id, iso(at(0, '2028-03-30'))]);
  await runTick(id, at(10, '2028-02-28'));
  expect(await enrollments(id)).toHaveLength(1);
  await runTick(id, at(10, '2028-02-29'));
  expect((await enrollments(id)).map((row) => row.sourceKey)).toEqual([
    'birthday:2027',
    'birthday:2028',
  ]);
  expect(await recipients(id)).toHaveLength(2);
});

it('a changed birthday in the same year cannot create a second enrollment', async () => {
  const id = await campaign({ endsAt: at(0, '2027-05-01') });
  const customer = await person('1992-04-12');
  await runTick(id, at(6, '2027-04-12'));
  await w.exec(`UPDATE customers SET birth_date = '1992-04-13' WHERE id = $1`, [customer]);
  birthDates.push('1992-04-13');
  await runTick(id, at(6, '2027-04-13'));
  expect(await enrollments(id)).toHaveLength(1);
  expect(await recipients(id)).toHaveLength(1);
});

it.each(['active', 'excluded'] as const)(
  'checks %s enrollment sources across a recursive merge lineage',
  async (status) => {
    const id = await campaign();
    const survivor = await person();
    const middle = await person(birth(), null);
    const merged = await person(birth(), null);
    await w.exec(`UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1`, [
      merged,
      middle,
    ]);
    await w.exec(`UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1`, [
      middle,
      survivor,
    ]);
    await w.exec(
      `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id,
      source_key, trigger_type, anchor_at, status, stop_reason, ended_at)
    VALUES ($1, $2, $3, $4, $5, 'birthday', $6, $7,
      CASE WHEN $7 = 'excluded' THEN 'baseline' END,
      CASE WHEN $7 = 'excluded' THEN now() END)`,
      [uuidv7(), w.tenant, id, merged, `birthday:${TODAY.slice(0, 4)}`, iso(anchor()), status],
    );
    await runTick(id, at(6));
    expect(await enrollments(id)).toHaveLength(1);
    expect(await recipients(id)).toEqual([]);
  },
);

it('rechecks a snapshot tag filter under the customer lock', async () => {
  const tag = uuidv7();
  await w.exec(
    `INSERT INTO customer_tag_defs (id, tenant_id, name, color) VALUES ($1, $2, 'Thử nghiệm', 'sky')`,
    [tag, w.tenant],
  );
  const id = await campaign({ filter: { tagIdsAny: [tag] } });
  await person();
  const tagged = await person();
  await runTick(id, at(6));
  expect(await enrollments(id)).toEqual([]);
  await w.exec(
    `INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
    VALUES ($1, $2, $3, $4)`,
    [w.tenant, tagged, tag, w.actors.owner.userId],
  );
  await runTick(id, at(10));
  expect(await enrollments(id)).toMatchObject([{ customer: tagged }]);
});

it('fails closed for an unsupported filter snapshot version', async () => {
  const id = await campaign({ filter: {}, filterVersion: 999 });
  await person();
  await runTick(id, at(6));
  expect(await enrollments(id)).toEqual([]);
});

it('pages past 200 skipped customers without dropping a later eligible customer', async () => {
  const id = await campaign({ filter: { tiers: ['vip'] } });
  const ids = Array.from({ length: 201 }, () => uuidv7()).sort();
  birthDates.push(birth());
  await w.exec(
    `WITH people AS (
      INSERT INTO customers (id, tenant_id, primary_branch_id, source, birth_date)
      SELECT c.id, $1, $2, 'manual', $4::date FROM unnest($3::uuid[]) c(id) RETURNING id
    ) INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
        thread_type, thread_id, status, status_at, last_message_at)
      SELECT t.id, $1, $2, $5, p.id, 'user', p.id::text, 'done', now(), now()
      FROM people p JOIN unnest($3::uuid[], $6::uuid[]) t(customer, id) ON t.customer = p.id`,
    [w.tenant, w.A, ids, birth(), w.accA, ids.map(() => uuidv7())],
  );
  await w.exec(`UPDATE customers SET tier = 'vip' WHERE id = $1`, [ids[200]]);
  await runTick(id, at(6));
  expect(await enrollments(id)).toMatchObject([{ customer: ids[200] }]);
  expect(await recipients(id)).toHaveLength(1);
}, 180_000);

it.each(['paused', 'old_version'] as const)('ignores %s ticks before scanning', async (state) => {
  const id = await campaign({ status: state === 'paused' ? 'paused' : 'running' });
  await person();
  if (state === 'old_version') await w.exec(`UPDATE campaigns SET version = 2 WHERE id = $1`, [id]);
  await runTick(id, at(6));
  expect(await enrollments(id)).toEqual([]);
  expect(await recipients(id)).toEqual([]);
  expect(
    await w.rows(sql`SELECT id FROM outbox_events
    WHERE payload->'data'->>'campaignId' = ${id}`),
  ).toEqual([]);
});

it('stops after the scan budget and the next hourly tick enrolls the rest', async () => {
  const id = await campaign();
  const first = await person();
  const second = await person();
  let clock = at(6);
  const base = jobContext(w.tenant);
  let calls = 0;
  const job = {
    ...base,
    inTenant: async <T>(fn: (tx: Tx) => Promise<T>) => {
      calls += 1;
      const result = await base.inTenant(fn);
      // Calls: 1 loads the campaign, 2 lists candidates, 3 enrolls the first customer.
      if (calls === 3) clock += DAILY_SCAN_BUDGET_MS + 1;
      return result;
    },
  };
  await scanDailySources(job, {
    campaignId: id,
    version: 1,
    until: at(7),
    now: () => clock,
  });
  expect((await enrollments(id)).map((row) => row.customer)).toEqual([first]);
  await runTick(id, at(7));
  expect((await enrollments(id)).map((row) => row.customer).sort()).toEqual([first, second].sort());
});

it('skips a customer whose enrollment throws and still enrolls later customers', async () => {
  const id = await campaign();
  const first = await person();
  const second = await person();
  const base = jobContext(w.tenant);
  let calls = 0;
  const job = {
    ...base,
    inTenant: async <T>(fn: (tx: Tx) => Promise<T>) => {
      calls += 1;
      // Call 3 is the first customer's enrollment (after the campaign load and candidate page).
      if (calls === 3) throw new Error('TEST_ENROLL_FAILED');
      return base.inTenant(fn);
    },
  };
  const result = await scanDailySources(job, {
    campaignId: id,
    version: 1,
    until: at(7),
    now: () => at(6),
  });
  expect(result).toEqual({ failed: 1 });
  expect((await enrollments(id)).map((row) => row.customer)).toEqual([second]);
  await runTick(id, at(7));
  expect((await enrollments(id)).map((row) => row.customer).sort()).toEqual([first, second].sort());
});

it('does not enroll when ends_at is before the window start', async () => {
  const id = await campaign({ endsAt: localDateTimeToUtcMs(TODAY, 6 * 60 + 30) });
  await person();
  await runTick(id, at(6));
  expect(await enrollments(id)).toEqual([]);
});

it('honors the tighter current window and drip step-one delay', async () => {
  const id = await campaign({ kind: 'drip', delayDays: 2 });
  const customer = await person();
  await w.exec(
    `UPDATE tenants SET settings = jsonb_set(settings, '{campaign,sendWindowStart}', '"09:17"') WHERE id = $1`,
    [w.tenant],
  );
  await runTick(id, at(6));
  const start = localDateTimeToUtcMs(TODAY, 9 * 60 + 17);
  expect(await enrollments(id)).toMatchObject([{ customer, anchorAt: start }]);
  expect(await recipients(id)).toMatchObject([
    { stepNo: 1, status: 'pending', dueAt: start + 2 * DAY },
  ]);
});

it('caps 5000 new enrollments per VN day and allows the next day', async () => {
  const id = await campaign();
  const customer = await person();
  await w.exec(
    `WITH batch AS (
      SELECT ($4::uuid[])[n] AS customer, ($5::uuid[])[n] AS enrollment
      FROM generate_series(1, 5000) s(n)
    ), people AS (
      INSERT INTO customers (id, tenant_id, primary_branch_id, source)
      SELECT customer, $1, $2, 'manual' FROM batch RETURNING id
    ) INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id,
        source_key, trigger_type, anchor_at, created_at)
      SELECT b.enrollment, $1, $3, p.id, $6, 'birthday', $7, $7
      FROM batch b JOIN people p ON p.id = b.customer`,
    [
      w.tenant,
      w.A,
      id,
      Array.from({ length: 5000 }, () => uuidv7()),
      Array.from({ length: 5000 }, () => uuidv7()),
      `birthday:${TODAY.slice(0, 4)}`,
      iso(at(6)),
    ],
  );
  await runTick(id, at(6));
  expect(await recipients(id)).toEqual([]);
  expect(await enrollments(id)).toHaveLength(5000);
  const next = utcMsToLocal(at(6) + DAY).date;
  await w.exec(`UPDATE customers SET birth_date = $2 WHERE id = $1`, [customer, birth(next)]);
  birthDates.push(birth(next));
  await runTick(id, at(6, next));
  expect(await recipients(id)).toMatchObject([{ customer, status: 'pending' }]);
  expect(await enrollments(id)).toHaveLength(5001);
}, 180_000);

it('isolates tenant B customers and cannot run tenant A campaigns in tenant B', async () => {
  const id = await campaign();
  const customer = await person();
  const foreign = uuidv7();
  await withTenant(w.otherTenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, birth_date)
      SELECT ${foreign}::uuid, current_setting('app.tenant_id')::uuid, id, 'manual', ${birth()}::date
      FROM branches LIMIT 1`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      SELECT ${uuidv7()}::uuid, tenant_id, branch_id, id, ${foreign}::uuid,
        'user', ${foreign}, 'done', now(), now() FROM channel_accounts LIMIT 1`);
  });
  await runTick(id, at(6), w.otherTenant);
  expect(await enrollments(id)).toEqual([]);
  await runTick(id, at(6));
  expect(await enrollments(id)).toMatchObject([{ customer }]);
  expect(
    await withTenant(
      w.otherTenant,
      async (tx) =>
        (await tx.execute(sql`SELECT id FROM campaign_enrollments WHERE campaign_id = ${id}::uuid`))
          .rows,
    ),
  ).toEqual([]);
});

it.each([0, 1])('feeds the birthday on day +%i with same-day expiry', async (days) => {
  const id = await campaign();
  await person();
  await runTick(id, at(6));
  const now = at(8) + days * DAY;
  const runner = createCampaignDispatchHandlers({ now: () => now })[
    'campaign.dispatch'
  ]![1] as JobRunner;
  try {
    await runner.run({ campaignId: id }, jobContext(w.tenant));
  } catch (error) {
    if (!(error instanceof Delayed)) throw error;
  }
  expect(await recipients(id)).toMatchObject([
    { status: days === 0 ? 'queued' : 'skipped', reason: days === 0 ? null : 'expired' },
  ]);
  const sends =
    await w.rows(sql`SELECT id FROM outbox_events WHERE payload->>'type' = 'campaign.send'
    AND payload->'data'->>'recipientId' IN (
      SELECT id::text FROM campaign_recipients WHERE campaign_id = ${id}::uuid)`);
  expect(sends).toHaveLength(days === 0 ? 1 : 0);
});
