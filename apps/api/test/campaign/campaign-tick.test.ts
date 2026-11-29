import {
  campaignTickSlot,
  campaignTickSlotStart,
  localDateTimeToUtcMs,
  nextCampaignTickSlot,
  utcMsToLocal,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { tenantSuspendedSubscription } from '../../src/modules/auth/tenant-suspension.consumer.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  channelDownSubscription,
  withCampaignTenantStop,
} from '../../src/modules/campaign/campaign-stop.consumer.js';
import { createCampaignDispatchHandlers } from '../../src/modules/campaign/campaign-dispatch.job.js';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import * as schedule from '../../src/modules/campaign/campaign-schedule.repository.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const DAY_MS = 86_400_000;
const TRIGGER = { type: 'new_customer', delayMinutes: 60 };
const STEPS = [
  { delayDays: 0, template: 'Hello {ten_khach}' },
  { delayDays: 1, template: 'Step two {co_so}' },
  { delayDays: 2, template: 'Step three {link_dat_lich}' },
];
const FILTER = { createdFrom: '2011-03-11', createdTo: '2011-03-11' };
const RULES = {
  sendWindowStart: '07:07',
  sendWindowEnd: '19:19',
  maxPerCustomer7d: 1,
  autoPauseErrorPct: 20,
};
const audit = new AuditWriter();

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
  await w.exec(`UPDATE channel_accounts SET session_state = 'connected' WHERE id = $1`, [w.accA]);
});

const iso = (ms: number) => new Date(ms).toISOString();
const testNow = () => localDateTimeToUtcMs(utcMsToLocal(Date.now()).date, 10 * 60);
type Status = 'running' | 'paused' | 'auto_paused';
async function continuous(
  status: Status = 'running',
  options: { endsAt?: string } = {},
): Promise<string> {
  const id = uuidv7();
  const now = Date.now();
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
       segment_id, template, trigger, steps, starts_at, ends_at, created_by, filter_snapshot,
       filter_version, rules_snapshot, approved_by, approved_at, pause_reason, paused_at,
       edited_since_approval)
     VALUES ($1, $2, $3, $4, 'drip', $5, $6, $7, NULL, $8::jsonb, $9::jsonb, $10, $11, $12,
       $13::jsonb, $14, $15::jsonb, $16, $17,
       CASE $6 WHEN 'paused' THEN 'manual' WHEN 'auto_paused' THEN 'error_rate' END,
       CASE WHEN $6 IN ('paused', 'auto_paused') THEN now() END, false)`,
    [
      id,
      w.tenant,
      w.A,
      w.accA,
      `Tick ${id}`,
      status,
      w.segA,
      JSON.stringify(TRIGGER),
      JSON.stringify(STEPS),
      iso(now - 30 * DAY_MS),
      options.endsAt ?? iso(now + 30 * DAY_MS),
      w.actors.ma.userId,
      JSON.stringify(FILTER),
      1,
      JSON.stringify(RULES),
      w.actors.owner.userId,
      iso(now - 30 * DAY_MS),
    ],
  );
  return id;
}
const activate = (campaignId: string, version: number, entry: 'approve' | 'schedule' | 'resume') =>
  withTenant(w.tenant, (tx) =>
    schedule.activateContinuous(tx, audit, {
      campaignId,
      version,
      entry,
      actorUserId: w.actors.owner.userId,
    }),
  );
type QueueJob = { id: string; type: string; data: Record<string, unknown> };
type CampaignState = {
  status: string;
  version: number;
  lastTick: string | null;
  reason: string | null;
};
const jobs = (id: string) =>
  w.rows<QueueJob>(sql`SELECT id::text AS id, payload->>'type' AS type,
      payload->'data' AS data FROM outbox_events
    WHERE event_type = 'queue.job' AND payload->'data'->>'campaignId' = ${id}
    ORDER BY payload->>'type', id`);
const campaignState = (id: string) =>
  w.rows<CampaignState>(sql`SELECT status, version, last_tick_at::text AS "lastTick",
      pause_reason AS reason
    FROM campaigns WHERE id = ${id}::uuid`);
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
  campaignId: string,
  version: number,
  slot: string,
  at: number,
  tenantId = w.tenant,
): Promise<number | null> {
  const runner = createCampaignTickHandlers({ now: () => at })['campaign.tick']![1] as JobRunner;
  try {
    await runner.run({ campaignId, version, slot }, jobContext(tenantId));
  } catch (error) {
    if (error instanceof Delayed) return error.ms;
    throw error;
  }
  return null;
}
async function runDispatch(campaignId: string, at: number): Promise<void> {
  const runner = createCampaignDispatchHandlers({ now: () => at })[
    'campaign.dispatch'
  ]![1] as JobRunner;
  try {
    await runner.run({ campaignId }, jobContext(w.tenant));
  } catch (error) {
    if (!(error instanceof Delayed)) throw error;
  }
}
type Person = { customer: string; conversation: string };
const person = async (index = 0) =>
  (
    await w.rows<Person>(sql`SELECT customer_id::text AS customer, id::text AS conversation
    FROM conversations WHERE channel_account_id = ${w.accA}::uuid ORDER BY id
    LIMIT 1 OFFSET ${index % 2}`)
  )[0]!;
async function enrollment(
  campaignId: string,
  p: Person,
  sourceKey: string,
  status: 'active' | 'completed' = 'active',
): Promise<string> {
  const id = uuidv7();
  const trigger = sourceKey.startsWith('birthday:') ? 'birthday' : 'new_customer';
  await w.exec(
    `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id, source_key,
       trigger_type, anchor_at, current_step, status, version, ended_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, 1,
       CASE WHEN $8 = 'completed' THEN now() END)`,
    [id, w.tenant, campaignId, p.customer, sourceKey, trigger, iso(testNow()), status],
  );
  return id;
}
async function recipient(
  campaignId: string,
  enrollmentId: string,
  p: Person,
  status: 'pending' | 'queued',
  message = false,
): Promise<string> {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
       customer_id, conversation_id, status, enrollment_id, step_no, due_at, queued_at,
       message_id, message_sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9::timestamptz,
       CASE WHEN $7 = 'queued' THEN now() END, CASE WHEN $10 THEN $11::uuid END,
       CASE WHEN $10 THEN now() END)`,
    [
      id,
      w.tenant,
      campaignId,
      w.accA,
      p.customer,
      p.conversation,
      status,
      enrollmentId,
      iso(testNow() - 60_000),
      message,
      uuidv7(),
    ],
  );
  return id;
}

it('delays before slot start and ignores stale, paused, broadcast and foreign-tenant ticks', async () => {
  const id = await continuous('running');
  const current = testNow();
  const futureSlot = nextCampaignTickSlot(campaignTickSlot(current));
  const futureStart = campaignTickSlotStart(futureSlot);
  expect(await runTick(id, 1, futureSlot, futureStart - 1234)).toBe(1234);
  expect(await jobs(id)).toEqual([]);

  const paused = await continuous('paused');
  const broadcast = await w.create('ma');
  await w.force(broadcast.id, 'running');
  const foreign = await w.create('foreign');
  await w.force(foreign.id, 'running', w.otherTenant);
  const slot = campaignTickSlot(current);
  await runTick(id, 2, slot, current);
  await runTick(paused, 1, slot, current);
  await runTick(broadcast.id, 1, slot, current);
  await runTick(foreign.id, 1, slot, current);
  expect(await jobs(id)).toEqual([]);
  expect(await jobs(paused)).toEqual([]);
  expect(await jobs(broadcast.id)).toEqual([]);
});

it('writes a slot feeder and next tick once across repeated and concurrent deliveries', async () => {
  const at = testNow();
  const slot = campaignTickSlot(at);
  const id = await continuous('running', { endsAt: iso(at + DAY_MS) });
  await runTick(id, 1, slot, at);
  await runTick(id, 1, slot, at);
  await Promise.all([runTick(id, 1, slot, at), runTick(id, 1, slot, at)]);

  const records = await jobs(id);
  // S7-12: ends_at is inside the 3-day lead, so the single campaign_ending notice is queued too.
  expect(records.map((job) => job.type).sort()).toEqual([
    'campaign.dispatch',
    'campaign.notify',
    'campaign.tick',
  ]);
  const dispatch = records.find((job) => job.type === 'campaign.dispatch')!;
  const tick = records.find((job) => job.type === 'campaign.tick')!;
  expect(Object.keys(dispatch.data)).toEqual(['campaignId']);
  expect(dispatch.data).toEqual({ campaignId: id });
  expect(dispatch.id).toBe(uuidv5(`${id.toLowerCase()}/dispatch/1/${slot}`, uuidv5.URL));
  expect(Object.keys(tick.data).sort()).toEqual(['campaignId', 'slot', 'version']);
  expect(tick.data).toEqual({ campaignId: id, version: 1, slot: nextCampaignTickSlot(slot) });
  expect(tick.id).toBe(
    uuidv5(`${id.toLowerCase()}/tick/1/${nextCampaignTickSlot(slot)}`, uuidv5.URL),
  );
  expect(await campaignState(id)).toMatchObject([{ status: 'running', version: 1 }]);
  expect((await campaignState(id))[0]!.lastTick).not.toBeNull();
});

it('a late tick jumps to the current slot: one feeder and the next tick after the current hour', async () => {
  const at = testNow();
  const current = campaignTickSlot(at);
  const missed = campaignTickSlot(at - 5 * 3_600_000);
  const id = await continuous('running', { endsAt: iso(at + DAY_MS) });
  await runTick(id, 1, missed, at);
  const records = await jobs(id);
  const dispatch = records.find((job) => job.type === 'campaign.dispatch')!;
  const tick = records.find((job) => job.type === 'campaign.tick')!;
  expect(dispatch.id).toBe(uuidv5(`${id.toLowerCase()}/dispatch/1/${current}`, uuidv5.URL));
  expect(tick.data).toEqual({ campaignId: id, version: 1, slot: nextCampaignTickSlot(current) });
});

it('continues one millisecond before ends_at, then completes once at ends_at and stops unsent work', async () => {
  const at = testNow();
  const slot = campaignTickSlot(at);
  const id = await continuous('running', { endsAt: iso(at + 1) });
  await runTick(id, 1, slot, at);
  expect((await campaignState(id))[0]).toMatchObject({ status: 'running', version: 1 });
  expect((await jobs(id)).map((job) => job.type).sort()).toEqual([
    'campaign.dispatch',
    'campaign.notify',
    'campaign.tick',
  ]);

  const end = await continuous('running', { endsAt: iso(at) });
  const people = await Promise.all([person(0), person(1), person(0), person(1)]);
  const activeIds = await Promise.all([
    enrollment(end, people[0]!, 'customer'),
    enrollment(end, people[1]!, 'customer'),
    enrollment(end, people[2]!, 'birthday:2025'),
  ]);
  const completedId = await enrollment(end, people[3]!, 'birthday:2026', 'completed');
  const recipientIds = await Promise.all([
    recipient(end, activeIds[0]!, people[0]!, 'pending'),
    recipient(end, activeIds[1]!, people[1]!, 'queued'),
    recipient(end, activeIds[2]!, people[2]!, 'queued', true),
  ]);
  await Promise.all([runTick(end, 1, slot, at), runTick(end, 1, slot, at)]);
  expect((await campaignState(end))[0]!.status).toBe('completed');
  expect(
    await w.rows(sql`SELECT from_status AS "from", to_status AS "to", reason_code AS reason,
        actor_user_id::text AS actor FROM campaign_status_history
      WHERE campaign_id = ${end}::uuid`),
  ).toEqual([{ from: 'running', to: 'completed', reason: 'completed', actor: null }]);
  expect(
    await w.rows(sql`SELECT actor_kind AS actor, after FROM audit_logs
      WHERE object_id = ${end}::uuid AND action = 'campaign.stopped'`),
  ).toEqual([{ actor: 'system', after: { reason: 'completed' } }]);
  const enrollmentRows = await w.rows(sql`SELECT id::text AS id, status, stop_reason AS reason,
        ended_at IS NOT NULL AS ended, version FROM campaign_enrollments
      WHERE campaign_id = ${end}::uuid ORDER BY id`);
  const expectedEnrollments = [
    { id: activeIds[0], status: 'stopped', reason: 'campaign_ended', ended: true, version: 2 },
    { id: activeIds[1], status: 'stopped', reason: 'campaign_ended', ended: true, version: 2 },
    { id: activeIds[2], status: 'stopped', reason: 'campaign_ended', ended: true, version: 2 },
    { id: completedId, status: 'completed', reason: null, ended: true, version: 1 },
  ].sort((a, b) => a.id.localeCompare(b.id));
  expect(enrollmentRows).toEqual(expectedEnrollments);
  const recipientRows = await w.rows(sql`SELECT id::text AS id, status, reason_code AS reason,
        decided_at IS NOT NULL AS decided FROM campaign_recipients
      WHERE id = ANY(${sql.param(recipientIds)}::uuid[]) ORDER BY id`);
  const expectedRecipients = [
    { id: recipientIds[0], status: 'skipped', reason: 'campaign_ended', decided: true },
    { id: recipientIds[1], status: 'skipped', reason: 'campaign_ended', decided: true },
    { id: recipientIds[2], status: 'queued', reason: null, decided: false },
  ].sort((a, b) => a.id.localeCompare(b.id));
  expect(recipientRows).toEqual(expectedRecipients);
  // Completion queues only the campaign_ended notice: no tick and no feeder.
  expect((await jobs(end)).map((job) => [job.type, job.data.kind])).toEqual([
    ['campaign.notify', 'campaign_ended'],
  ]);
});

it('a continuous dispatch racing campaign completion cannot queue a recipient', async () => {
  const at = testNow();
  const slot = campaignTickSlot(at);
  const racing = await continuous('running', { endsAt: iso(at) });
  const p = await person();
  const enrollmentId = await enrollment(racing, p, 'customer');
  const recipientId = await recipient(racing, enrollmentId, p, 'pending');
  await Promise.all([runTick(racing, 1, slot, at), runDispatch(racing, at)]);
  expect((await campaignState(racing))[0]!.status).toBe('completed');
  expect(
    await w.rows(sql`SELECT status FROM campaign_recipients WHERE id = ${recipientId}::uuid`),
  ).toEqual([{ status: 'skipped' }]);
});

it('HTTP cancel stops continuous enrollments and skips unsent recipients', async () => {
  const id = await continuous('running');
  const p1 = await person(0);
  const p2 = await person(1);
  const p3 = await person(0);
  const e1 = await enrollment(id, p1, 'customer');
  const e2 = await enrollment(id, p2, 'customer');
  const e3 = await enrollment(id, p3, 'birthday:2026');
  const ids = await Promise.all([
    recipient(id, e1, p1, 'pending'),
    recipient(id, e2, p2, 'queued'),
    recipient(id, e3, p3, 'queued', true),
  ]);
  const cancelled = await w.call('owner', 'POST', `/campaigns/${id}/cancel`, { version: 1 });
  expect(cancelled.status, cancelled.text).toBe(200);
  expect(
    await w.rows(sql`SELECT status, stop_reason AS reason FROM campaign_enrollments
      WHERE campaign_id = ${id}::uuid ORDER BY id`),
  ).toEqual(Array(3).fill({ status: 'stopped', reason: 'campaign_cancelled' }));
  const cancelRows = await w.rows(sql`SELECT id::text AS id, status, reason_code AS reason
      FROM campaign_recipients WHERE id = ANY(${sql.param(ids)}::uuid[]) ORDER BY id`);
  const expectedCancelRows = [
    { id: ids[0], status: 'skipped', reason: 'campaign_cancelled' },
    { id: ids[1], status: 'skipped', reason: 'campaign_cancelled' },
    { id: ids[2], status: 'queued', reason: null },
  ].sort((a, b) => a.id.localeCompare(b.id));
  expect(cancelRows).toEqual(expectedCancelRows);
});

it('a channel-down tick is stale after auto-pause; resume starts a new version chain', async () => {
  const id = await continuous('running');
  const slot = campaignTickSlot(testNow());
  await w.exec(`UPDATE channel_accounts SET session_state = 'qr_required' WHERE id = $1`, [w.accA]);
  await channelDownSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: {
      channelAccountId: w.accA,
      state: 'qr_required',
      reason: null,
      at: new Date().toISOString(),
    },
  });
  expect((await campaignState(id))[0]).toMatchObject({ status: 'auto_paused', version: 2 });
  await runTick(id, 1, slot, testNow());
  expect((await jobs(id)).filter((job) => job.type === 'campaign.tick')).toEqual([]);

  await w.exec(`UPDATE channel_accounts SET session_state = 'connected' WHERE id = $1`, [w.accA]);
  await activate(id, 2, 'resume');
  expect((await campaignState(id))[0]).toMatchObject({ status: 'running', version: 3 });
  expect((await jobs(id)).filter((job) => job.type === 'campaign.tick')).toMatchObject([
    { type: 'campaign.tick', data: { campaignId: id, version: 3 } },
  ]);

  await w.exec(
    `UPDATE tenants SET status = 'suspended',
      session_cutoff_at = COALESCE(session_cutoff_at, now()) WHERE id = $1`,
    [w.tenant],
  );
  const stopped = withCampaignTenantStop(tenantSuspendedSubscription);
  const changedAt = new Date().toISOString();
  await stopped.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: {
      tenantId: w.tenant,
      status: 'suspended',
      sessionCutoffAt: changedAt,
      changedAt,
    },
  });
  expect((await campaignState(id))[0]).toMatchObject({
    status: 'auto_paused',
    version: 4,
    reason: 'tenant_suspended',
  });
});
