// S7-08d: real HTTP activation and source producers -> stored outbox -> enrollment consumers.
import type { CampaignContinuousKind, CampaignTrigger } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import {
  appointmentCompletedSubscription,
  customerCreatedSubscription,
} from '../../src/modules/campaign/campaign-trigger.consumer.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { codeOf, json } from '../support/session-http.js';
import { type Key, transitionWorld } from './campaign-transitions.fixture.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const APPOINTMENT = {
  type: 'appointment_completed',
  serviceIds: null,
  delayMinutes: 60,
} as const;
let w: Awaited<ReturnType<typeof transitionWorld>>;
let service: string;
beforeAll(async () => {
  w = await transitionWorld();
  service = uuidv7();
  await w.exec(
    'INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES ($1, $2, $3, 60)',
    [service, w.tenant, 'Event flow treatment'],
  );
  for (const branch of [w.A, w.B]) {
    await w.exec(
      'INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)',
      [w.tenant, branch, service],
    );
    await w.exec(
      'INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES ($1, $2, $3)',
      [w.tenant, branch, w.actors.sa.userId],
    );
  }
}, 60_000);
afterAll(async () => {
  await w?.close();
});
beforeEach(async () => {
  await w.approval(true);
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
    pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
});

const body = (kind: CampaignContinuousKind, trigger: CampaignTrigger) => ({
  name: `Event flow ${uuidv7()}`,
  branchId: w.A,
  channelAccountId: w.accA,
  kind,
  trigger,
  segmentId: trigger.type === 'segment_entry' ? w.segA : null,
  steps: [
    { delayDays: 0, template: 'Chào {ten_khach}' },
    ...(kind === 'drip' ? [{ delayDays: 1, template: 'Hẹn gặp tại {co_so}' }] : []),
  ],
  endsAt: new Date(Date.now() + 30 * DAY).toISOString(),
});
const post = (key: Key, id: string, action: string, version: number) =>
  w.call(key, 'POST', `/campaigns/${id}/${action}`, { version });
type Tick = { id: string; data: { campaignId: string; version: number; slot: string } };
async function activate(kind: 'event' | 'drip', trigger: CampaignTrigger) {
  const create = await w.call('owner', 'POST', '/campaigns', body(kind, trigger));
  expect(create.status, create.text).toBe(201);
  expect(json(create.text)).toMatchObject({ kind, trigger, status: 'draft', version: 1 });
  const draft = json(create.text) as { id: string; version: number };
  const submit = await post('owner', draft.id, 'submit', draft.version);
  expect(submit.status, submit.text).toBe(200);
  expect(json(submit.text)).toMatchObject({ status: 'pending_approval', version: 2 });
  // Approval is required: a second owner approves the creator's submission.
  const approve = await post('o2', draft.id, 'approve', 2);
  expect(approve.status, approve.text).toBe(200);
  expect(json(approve.text)).toMatchObject({ status: 'running', version: 3 });
  expect(
    await w.rows(sql`SELECT from_status, to_status FROM campaign_status_history
      WHERE campaign_id = ${draft.id}::uuid AND to_status = 'running'`),
  ).toEqual([{ from_status: 'pending_approval', to_status: 'running' }]);
  const ticks = await w.rows<Tick>(sql`SELECT id::text AS id, payload->'data' AS data
    FROM outbox_events WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.tick'
      AND payload->'data'->>'campaignId' = ${draft.id}`);
  expect(ticks).toHaveLength(1);
  expect(ticks[0]!.data).toMatchObject({ campaignId: draft.id, version: 3 });
  return { id: draft.id, tick: ticks[0]! };
}

async function runTick(tick: Tick) {
  const runner = createCampaignTickHandlers({ now: Date.now })['campaign.tick']![1] as JobRunner;
  await runner.run(tick.data, {
    tenantId: w.tenant,
    jobId: tick.id,
    addedAt: Date.now(),
    inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(w.tenant, fn),
    delay: async () => {
      throw new Error('UNEXPECTED_DELAY');
    },
    rateLimit: async () => {
      throw new Error('UNEXPECTED_RATE_LIMIT');
    },
  });
}

const state = async (id: string) => ({
  enrollments: await w.rows<{
    id: string;
    customerId: string;
    triggerType: string;
    appointmentId: string | null;
    anchorAt: number;
  }>(sql`SELECT id::text AS id, customer_id::text AS "customerId", trigger_type AS "triggerType",
    appointment_id::text AS "appointmentId", (extract(epoch FROM anchor_at) * 1000)::float8 AS "anchorAt"
    FROM campaign_enrollments WHERE campaign_id = ${id}::uuid`),
  recipients: await w.rows(sql`SELECT enrollment_id::text AS "enrollmentId",
    customer_id::text AS "customerId", step_no AS "stepNo", status,
    (extract(epoch FROM due_at) * 1000)::float8 AS "dueAt"
    FROM campaign_recipients WHERE campaign_id = ${id}::uuid`),
});
const effects = () =>
  w.rows(sql`SELECT (SELECT count(*)::int FROM campaigns) AS campaigns,
    (SELECT coalesce(sum(version), 0)::int FROM campaigns) AS versions,
    (SELECT count(*)::int FROM campaign_status_history) AS history,
    (SELECT count(*)::int FROM campaign_enrollments) AS enrollments,
    (SELECT count(*)::int FROM campaign_recipients) AS recipients,
    (SELECT count(*)::int FROM outbox_events) AS outbox,
    (SELECT count(*)::int FROM audit_logs) AS audits`);

async function customer(key: Key, branchId: string) {
  const reply = await w.call(key, 'POST', '/customers', {
    fullName: `Event customer ${uuidv7()}`,
  });
  expect(reply.status, reply.text).toBe(201);
  const id = (json(reply.text) as { id: string }).id;
  // S15-06e: POST /customers stores no primary branch (ADR 0003 M19); new_customer still reads it
  // until S15-08, so the fixture places the customer at the campaign's branch.
  await w.exec('UPDATE customers SET primary_branch_id = $1 WHERE id = $2', [branchId, id]);
  return id;
}

async function complete(branch: 'A' | 'B') {
  const key = branch === 'A' ? 'owner' : 'mb';
  const branchId = w[branch];
  const customerId = await customer(key, branchId);
  const appointmentId = uuidv7();
  const startsAt = Date.now() - 2 * HOUR;
  // Only the initial in-progress appointment is a fixture; HTTP writes completion and its event.
  // Match booking API millisecond precision: transitions round-trip blocked_until through Date.
  await w.exec(
    `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
       starts_at, ends_at, blocked_until, status, source, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $8::timestamptz, $9::timestamptz,
       $9::timestamptz, 'in_progress', 'staff', $7)`,
    [
      appointmentId,
      w.tenant,
      customerId,
      branchId,
      service,
      w.actors.sa.userId,
      w.actors[key].userId,
      new Date(startsAt).toISOString(),
      new Date(startsAt + HOUR).toISOString(),
    ],
  );
  const reply = await w.call(key, 'POST', `/appointments/${appointmentId}/complete`, {
    version: 1,
  });
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text)).toMatchObject({ id: appointmentId, status: 'completed', version: 2 });
  const events = await w.rows<{ id: string; version: number; payload: unknown }>(sql`
    SELECT id::text AS id, payload_version AS version, payload FROM outbox_events
    WHERE event_type = 'appointment.completed' AND payload->>'appointmentId' = ${appointmentId}`);
  expect(events).toHaveLength(1);
  expect(events[0]!.version).toBe(appointmentCompletedSubscription.version);
  expect(events[0]!.payload).toEqual({ appointmentId, customerId, serviceId: service, branchId });
  const history = await w.rows<{ at: number }>(sql`SELECT
    (extract(epoch FROM created_at) * 1000)::float8 AS at FROM appointment_status_history
    WHERE appointment_id = ${appointmentId}::uuid AND to_status = 'completed'`);
  expect(history).toHaveLength(1);
  return {
    appointmentId,
    customerId,
    completedAt: Math.trunc(history[0]!.at),
    event: {
      eventId: events[0]!.id,
      tenantId: w.tenant,
      data: appointmentCompletedSubscription.schema.parse(events[0]!.payload),
    },
  };
}

it('activates an event campaign and enrolls its real HTTP appointment completion once', async () => {
  const campaign = await activate('event', APPOINTMENT);
  expect(await state(campaign.id)).toEqual({ enrollments: [], recipients: [] });
  const source = await complete('A');
  await appointmentCompletedSubscription.handle(source.event);
  const enrolled = await state(campaign.id);
  expect(enrolled.enrollments).toHaveLength(1);
  expect(enrolled.enrollments[0]).toMatchObject({
    customerId: source.customerId,
    triggerType: 'appointment_completed',
    appointmentId: source.appointmentId,
    anchorAt: source.completedAt,
  });
  expect(enrolled.recipients).toEqual([
    {
      enrollmentId: enrolled.enrollments[0]!.id,
      customerId: source.customerId,
      stepNo: 1,
      status: 'pending',
      dueAt: source.completedAt + HOUR,
    },
  ]);
  await appointmentCompletedSubscription.handle(source.event);
  await runTick(campaign.tick);
  expect(await state(campaign.id)).toEqual(enrolled);
});

it('does not enroll branch B completions by its manager into a campaign of branch A', async () => {
  const campaign = await activate('event', APPOINTMENT);
  expect(codeOf(await w.call('mb', 'GET', `/campaigns/${campaign.id}`))).toBe('404 NOT_FOUND');
  const source = await complete('B');
  await appointmentCompletedSubscription.handle(source.event);
  await runTick(campaign.tick);
  expect(await state(campaign.id)).toEqual({ enrollments: [], recipients: [] });
});

it('activates a new_customer drip and enrolls the POST /customers outbox payload', async () => {
  const campaign = await activate('drip', { type: 'new_customer', delayMinutes: 60 });
  const customerId = await customer('owner', w.A);
  const events = await w.rows<{ id: string; version: number; payload: unknown }>(sql`
    SELECT id::text AS id, payload_version AS version, payload FROM outbox_events
    WHERE event_type = 'customer.created' AND payload->>'customerId' = ${customerId}`);
  expect(events).toHaveLength(1);
  expect(events[0]!.version).toBe(customerCreatedSubscription.version);
  expect(events[0]!.payload).toEqual({ customerId, source: 'manual' });
  await customerCreatedSubscription.handle({
    tenantId: w.tenant,
    eventId: events[0]!.id,
    data: customerCreatedSubscription.schema.parse(events[0]!.payload),
  });
  const created = await w.rows<{ at: number }>(sql`SELECT
    (extract(epoch FROM created_at) * 1000)::float8 AS at FROM customers
    WHERE id = ${customerId}::uuid`);
  const enrolled = await state(campaign.id);
  expect(enrolled.enrollments).toHaveLength(1);
  expect(enrolled.enrollments[0]).toMatchObject({
    customerId,
    triggerType: 'new_customer',
    appointmentId: null,
    anchorAt: Math.trunc(created[0]!.at),
  });
  expect(enrolled.recipients).toEqual([
    {
      enrollmentId: enrolled.enrollments[0]!.id,
      customerId,
      stepNo: 1,
      status: 'pending',
      dueAt: Math.trunc(created[0]!.at) + HOUR,
    },
  ]);
});

it('enforces campaign.create, branch scope and tenant isolation for enabled triggers', async () => {
  const campaign = await activate('event', APPOINTMENT);
  const foreign = await w.create('foreign');
  const before = await effects();
  expect(codeOf(await w.call('sa', 'POST', '/campaigns', body('event', APPOINTMENT)))).toBe(
    '403 PERMISSION_DENIED',
  );
  expect(codeOf(await w.call('mb', 'POST', '/campaigns', body('event', APPOINTMENT)))).toBe(
    '404 NOT_FOUND',
  );
  expect(codeOf(await w.call('foreign', 'GET', `/campaigns/${campaign.id}`))).toBe('404 NOT_FOUND');
  expect(codeOf(await w.call('owner', 'GET', `/campaigns/${foreign.id}`))).toBe('404 NOT_FOUND');
  expect(codeOf(await post('owner', foreign.id, 'submit', foreign.version))).toBe('404 NOT_FOUND');
  expect(await effects()).toEqual(before);
});
