// S7-08b: appointment_completed enrollment through pub/sub and the durable tick reconcile.
import { setTimeout as sleep } from 'node:timers/promises';
import { campaignTickSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import { appointmentCompletedSubscription } from '../../src/modules/campaign/campaign-trigger.consumer.js';
import { feedStepOne } from '../../src/modules/campaign/campaign-step-feed.repository.js';
import { withTenant, type Tx } from '../../src/platform/db/index.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { EventSubscriber } from '../../src/platform/outbox/subscriber.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const RULES = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
};

let w: Awaited<ReturnType<typeof transitionWorld>>;
let serviceA: string;
let serviceB: string;
let foreignBranch: string;
let foreignService: string;
const servicesForCampaign = new Map<string, string>();
beforeAll(async () => {
  w = await transitionWorld();
  serviceA = uuidv7();
  serviceB = uuidv7();
  await w.exec(
    'INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES ($1, $2, $3, 60)',
    [serviceA, w.tenant, 'Appointment trigger service A'],
  );
  await w.exec(
    'INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES ($1, $2, $3, 60)',
    [serviceB, w.tenant, 'Appointment trigger service B'],
  );
  for (const [branch, service] of [
    [w.A, serviceA],
    [w.B, serviceA],
  ] as const) {
    await w.exec(
      'INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)',
      [w.tenant, branch, service],
    );
    await w.exec(
      'INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES ($1, $2, $3)',
      [w.tenant, branch, w.actors.sa.userId],
    );
  }
  await w.exec(
    'INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)',
    [w.tenant, w.A, serviceB],
  );
  foreignBranch = await withTenant(
    w.otherTenant,
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`SELECT branch_id::text AS id
      FROM channel_accounts ORDER BY id LIMIT 1`)
      ).rows[0]!.id,
  );
  foreignService = uuidv7();
  await asOwnerTenant(w.otherTenant, async (client) => {
    await client.query(
      'INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES ($1, $2, $3, 60)',
      [foreignService, w.otherTenant, 'Foreign appointment trigger service'],
    );
    await client.query(
      'INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)',
      [w.otherTenant, foreignBranch, foreignService],
    );
    await client.query(
      'INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES ($1, $2, $3)',
      [w.otherTenant, foreignBranch, w.actors.foreign.userId],
    );
  });
}, 60_000);
afterAll(async () => {
  await w?.close();
});
beforeEach(async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
});

async function campaign(
  options: {
    branch?: string;
    services?: string[] | null;
    endsAt?: number;
    history?: { status: string; at: number }[];
  } = {},
) {
  const id = uuidv7();
  const started = NOW - 2 * DAY;
  const branch = options.branch ?? w.A;
  const services = options.services === undefined ? [uuidv7()] : options.services;
  for (const service of services ?? []) {
    if (service !== serviceA && service !== serviceB) {
      await w.exec(
        'INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES ($1, $2, $3, 60)',
        [service, w.tenant, `Appointment trigger ${service}`],
      );
      await w.exec(
        'INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)',
        [w.tenant, branch, service],
      );
    }
  }
  if (services?.length === 1) servicesForCampaign.set(id, services[0]!);
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
       template, trigger, steps, starts_at, ends_at, created_by, filter_snapshot, filter_version,
       rules_snapshot, approved_by, approved_at)
     VALUES ($1, $2, $3, $4, 'event', $5, 'running', NULL, $6::jsonb, $7::jsonb,
       $8::timestamptz, $9::timestamptz, $10, '{}'::jsonb, 1, $11::jsonb, $10, $8::timestamptz)`,
    [
      id,
      w.tenant,
      branch,
      branch === w.B ? w.accB : w.accA,
      `Appointment ${id}`,
      JSON.stringify({
        type: 'appointment_completed',
        serviceIds: services,
        delayMinutes: 60,
      }),
      JSON.stringify([{ delayDays: 0, template: 'Appointment follow up' }]),
      iso(started),
      iso(options.endsAt ?? NOW + 10 * DAY),
      w.actors.owner.userId,
      JSON.stringify(RULES),
    ],
  );
  const history = options.history ?? [{ status: 'running', at: started }];
  for (let i = 0; i < history.length; i += 1) {
    const item = history[i]!;
    const previous = history[i - 1];
    await w.exec(
      `INSERT INTO campaign_status_history (id, tenant_id, campaign_id, from_status, to_status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
      [uuidv7(), w.tenant, id, previous?.status ?? 'pending_approval', item.status, iso(item.at)],
    );
  }
  return id;
}

async function appointment(
  options: {
    tenant?: string;
    branch?: string;
    customer?: string;
    service?: string;
    completedAt?: number;
    status?: string;
  } = {},
) {
  const tenant = options.tenant ?? w.tenant;
  const branch = options.branch ?? (tenant === w.otherTenant ? foreignBranch : w.A);
  const service = options.service ?? (tenant === w.otherTenant ? foreignService : serviceA);
  const customer = options.customer ?? uuidv7();
  const id = uuidv7();
  const completedAt = options.completedAt ?? NOW - HOUR;
  const exec = (text: string, params: unknown[]) =>
    tenant === w.otherTenant
      ? asOwnerTenant(tenant, (client) => client.query(text, params))
      : w.exec(text, params);
  if (options.customer === undefined)
    await exec(
      `INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name, created_at)
       VALUES ($1, $2, $3, 'manual', $4, $5::timestamptz)`,
      [customer, tenant, branch, `Trigger customer ${customer}`, iso(completedAt - HOUR)],
    );
  await exec(
    `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
       starts_at, ends_at, blocked_until, status, source, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $8::timestamptz,
       $9, 'staff', $10)`,
    [
      id,
      tenant,
      customer,
      branch,
      service,
      tenant === w.otherTenant ? w.actors.foreign.userId : w.actors.sa.userId,
      iso(completedAt - HOUR),
      iso(completedAt),
      options.status ?? 'completed',
      tenant === w.otherTenant ? w.actors.foreign.userId : w.actors.owner.userId,
    ],
  );
  if ((options.status ?? 'completed') === 'completed')
    await exec(
      `INSERT INTO appointment_status_history (id, tenant_id, appointment_id, from_status,
         to_status, actor_kind, created_at)
       VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4::timestamptz)`,
      [uuidv7(), tenant, id, iso(completedAt)],
    );
  return { id, customer, completedAt, tenant, branch, service };
}

const eventFor = (source: Awaited<ReturnType<typeof appointment>>) => ({
  appointmentId: source.id,
  customerId: source.customer,
  serviceId: source.service,
  branchId: source.branch,
});
const enrollments = (campaignId: string) =>
  w.rows<{
    id: string;
    customer: string;
    source: string;
    appointment: string | null;
    anchorAt: number;
    status: string;
  }>(sql`SELECT id::text AS id, customer_id::text AS customer, source_key AS source,
      appointment_id::text AS appointment, (extract(epoch FROM anchor_at) * 1000)::float8 AS "anchorAt", status
    FROM campaign_enrollments WHERE campaign_id = ${campaignId}::uuid ORDER BY id`);
const recipients = (campaignId: string) =>
  w.rows<{
    id: string;
    enrollment: string;
    customer: string;
    step: number;
    status: string;
    dueAt: number;
  }>(
    sql`SELECT id::text AS id, enrollment_id::text AS enrollment, customer_id::text AS customer, step_no AS step,
        status, (extract(epoch FROM due_at) * 1000)::float8 AS "dueAt" FROM campaign_recipients
      WHERE campaign_id = ${campaignId}::uuid ORDER BY id`,
  );

async function runTick(campaignId: string, at = NOW, tenantId = w.tenant) {
  const runner = createCampaignTickHandlers({ now: () => at })['campaign.tick']![1] as JobRunner;
  await runner.run(
    { campaignId, version: 1, slot: campaignTickSlot(at) },
    {
      tenantId,
      jobId: uuidv7(),
      addedAt: at,
      inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(tenantId, fn),
      delay: async (ms) => {
        throw new Error(`UNEXPECTED_DELAY_${ms}`);
      },
      rateLimit: async () => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    },
  );
}

it('enrolls once from appointment.completed and records the appointment anchor and due step', async () => {
  const id = await campaign();
  const source = await appointment({ service: servicesForCampaign.get(id) });
  const delivered = { eventId: uuidv7(), tenantId: w.tenant, data: eventFor(source) };
  await appointmentCompletedSubscription.handle(delivered);
  await appointmentCompletedSubscription.handle(delivered);
  const enrolled = await enrollments(id);
  expect(enrolled).toHaveLength(1);
  expect(enrolled[0]).toMatchObject({
    customer: source.customer,
    source: 'customer',
    appointment: source.id,
    status: 'active',
  });
  expect(enrolled[0]!.anchorAt).toBeCloseTo(source.completedAt, 2);
  const [recipient] = await recipients(id);
  expect(recipient).toMatchObject({
    enrollment: enrolled[0]!.id,
    customer: source.customer,
    step: 1,
    status: 'pending',
  });
  expect(recipient!.dueAt).toBeCloseTo(source.completedAt + HOUR, 2);
});

it('deduplicates concurrent events and event/tick deliveries in either order', async () => {
  const concurrent = await campaign();
  const concurrentAppt = await appointment({ service: servicesForCampaign.get(concurrent) });
  const event = {
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: eventFor(concurrentAppt),
  };
  await Promise.all([
    appointmentCompletedSubscription.handle(event),
    appointmentCompletedSubscription.handle({ ...event, eventId: uuidv7() }),
  ]);
  expect(await enrollments(concurrent)).toHaveLength(1);
  expect(await recipients(concurrent)).toHaveLength(1);

  const eventFirst = await campaign();
  const firstAppt = await appointment({ service: servicesForCampaign.get(eventFirst) });
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: eventFor(firstAppt),
  });
  await runTick(eventFirst);
  expect(await enrollments(eventFirst)).toHaveLength(1);

  const tickFirst = await campaign();
  const secondAppt = await appointment({ service: servicesForCampaign.get(tickFirst) });
  await runTick(tickFirst);
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: eventFor(secondAppt),
  });
  expect(await enrollments(tickFirst)).toHaveLength(1);

  const missed = await campaign();
  await appointment({ service: servicesForCampaign.get(missed) });
  await runTick(missed);
  expect(await enrollments(missed)).toHaveLength(1);
});

it('only enrolls matching branch, service and running-at-completion appointments in the reconcile window', async () => {
  const runningAt = NOW - 2 * DAY;
  const c = await campaign({
    services: [serviceA],
    history: [
      { status: 'running', at: runningAt },
      { status: 'paused', at: NOW - 90 * 60_000 },
      { status: 'running', at: NOW - 30 * 60_000 },
    ],
  });
  const before = await appointment({ completedAt: runningAt - 1, service: serviceA });
  const duringPause = await appointment({ completedAt: NOW - HOUR, service: serviceA });
  const otherBranch = await appointment({ branch: w.B });
  const wrongService = await appointment({ service: serviceB });
  await Promise.all(
    [before, duringPause, otherBranch, wrongService].map((source) =>
      appointmentCompletedSubscription.handle({
        eventId: uuidv7(),
        tenantId: w.tenant,
        data: { ...eventFor(source), ...(source === otherBranch ? { branchId: w.A } : {}) },
      }),
    ),
  );
  expect(await enrollments(c)).toEqual([]);

  const anyService = await campaign({ services: null });
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: eventFor(wrongService),
  });
  expect(await enrollments(anyService)).toHaveLength(1);
});

it('uses one enrollment per customer across appointments and follows merge lineage', async () => {
  const c = await campaign();
  const first = await appointment({ service: servicesForCampaign.get(c) });
  const second = await appointment({
    customer: first.customer,
    completedAt: first.completedAt + 1,
    service: servicesForCampaign.get(c),
  });
  for (const source of [first, second])
    await appointmentCompletedSubscription.handle({
      eventId: uuidv7(),
      tenantId: w.tenant,
      data: eventFor(source),
    });
  expect(await enrollments(c)).toHaveLength(1);

  const mergedCampaign = await campaign();
  const keeper = uuidv7();
  const merged = await appointment({ service: servicesForCampaign.get(mergedCampaign) });
  await w.exec(
    `INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name)
     VALUES ($1, $2, $3, 'manual', 'Merge keeper')`,
    [keeper, w.tenant, w.A],
  );
  await w.exec(`UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1`, [
    merged.customer,
    keeper,
  ]);
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: eventFor(merged),
  });
  expect(await enrollments(mergedCampaign)).toMatchObject([{ customer: keeper }]);

  const existingCampaign = await campaign();
  const existingSource = await appointment({
    customer: merged.customer,
    service: servicesForCampaign.get(existingCampaign),
  });
  await w.exec(
    `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id, source_key,
       trigger_type, appointment_id, anchor_at, status, current_step)
     VALUES ($1, $2, $3, $4, 'customer', 'appointment_completed', $5, $6::timestamptz, 'active', 1)`,
    [
      uuidv7(),
      w.tenant,
      existingCampaign,
      merged.customer,
      existingSource.id,
      iso(existingSource.completedAt),
    ],
  );
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: eventFor(existingSource),
  });
  expect(await enrollments(existingCampaign)).toHaveLength(1);
});

it('rejects late, ended, and cross-tenant event candidates and does not cross RLS', async () => {
  const lateCampaign = await campaign();
  const late = await appointment({
    completedAt: NOW - 26 * HOUR,
    service: servicesForCampaign.get(lateCampaign),
  });
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: eventFor(late),
  });
  expect(await enrollments(lateCampaign)).toEqual([]);

  const ends = await campaign({ endsAt: NOW + 30 * 60_000 });
  const dueAfterEnd = await appointment({
    completedAt: NOW - 30 * 60_000,
    service: servicesForCampaign.get(ends),
  });
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: eventFor(dueAfterEnd),
  });
  expect(await enrollments(ends)).toEqual([]);

  const tenantA = await campaign();
  const foreign = await appointment({ tenant: w.otherTenant });
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: { ...eventFor(foreign), branchId: w.A },
  });
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.otherTenant,
    data: eventFor(foreign),
  });
  expect(await enrollments(tenantA)).toEqual([]);
  expect(
    await withTenant(w.otherTenant, (tx) =>
      tx.execute(sql`SELECT id FROM campaigns WHERE id = ${tenantA}::uuid`),
    ),
  ).toMatchObject({ rows: [] });
  expect(
    await withTenant(w.otherTenant, (tx) =>
      tx.execute<{ status: string }>(
        sql`SELECT status FROM appointments WHERE id = ${foreign.id}::uuid`,
      ),
    ),
  ).toMatchObject({ rows: [{ status: 'completed' }] });
});

it('the appointment trigger does not enroll when the due step is at campaign end', async () => {
  const c = await campaign({ endsAt: NOW + 30 * 60_000 });
  const source = await appointment({
    completedAt: NOW - 30 * 60_000,
    service: servicesForCampaign.get(c),
  });
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: eventFor(source),
  });
  expect(await enrollments(c)).toEqual([]);
});

it('stops a pending appointment enrollment when its source leaves completed before feed', async () => {
  const c = await campaign();
  const source = await appointment({ service: servicesForCampaign.get(c) });
  await appointmentCompletedSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenant,
    data: eventFor(source),
  });
  const [enrollment] = await enrollments(c);
  const [recipient] = await recipients(c);
  await w.exec(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [source.id]);
  await withTenant(w.tenant, (tx) =>
    feedStepOne(tx, {
      campaignId: c,
      recipientId: recipient!.id,
      rules: RULES,
      now: NOW,
    }),
  );
  expect(await enrollments(c)).toMatchObject([{ id: enrollment!.id, status: 'stopped' }]);
  expect(await recipients(c)).toMatchObject([{ enrollment: enrollment!.id, status: 'skipped' }]);
  expect(
    await w.rows(sql`SELECT id FROM outbox_events WHERE event_type = 'queue.job'
      AND payload->>'type' = 'campaign.send'
      AND payload->'data'->>'recipientId' IN (
        SELECT id::text FROM campaign_recipients WHERE campaign_id = ${c}::uuid)`),
  ).toEqual([]);
});

it('reports a failed appointment event handler without changing the completed appointment', async () => {
  const c = await campaign();
  const source = await appointment({ service: servicesForCampaign.get(c) });
  const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
  const connection = new Redis(redisOptions(config.redis));
  const publisher = new Redis(redisOptions(config.redis));
  const reports: string[] = [];
  const subscription = new EventSubscriber(
    connection,
    [
      {
        ...appointmentCompletedSubscription,
        handle: async (event) => {
          const data = appointmentCompletedSubscription.schema.parse(event.data);
          await appointmentCompletedSubscription.handle({ ...event, data });
          throw new Error('TEST_HANDLER_FAILURE');
        },
      },
    ],
    (code) => reports.push(code),
  );
  try {
    await subscription.start();
    await publisher.publish(
      eventChannel(w.tenant, 'appointment.completed'),
      JSON.stringify({
        eventId: uuidv7(),
        tenantId: w.tenant,
        type: 'appointment.completed',
        version: 1,
        data: eventFor(source),
      }),
    );
    for (let i = 0; i < 50 && reports.length === 0; i += 1) await sleep(40);
    expect(reports).toEqual(['HANDLER_FAILED']);
    expect(
      await w.rows<{ status: string }>(sql`SELECT status FROM appointments
        WHERE id = ${source.id}::uuid`),
    ).toEqual([{ status: 'completed' }]);
    expect(await enrollments(c)).toHaveLength(1);
  } finally {
    await subscription.close();
    publisher.disconnect();
  }
});
