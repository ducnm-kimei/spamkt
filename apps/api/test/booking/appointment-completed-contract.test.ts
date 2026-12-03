import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { appointmentCompletedSubscription } from '../../src/modules/campaign/campaign-trigger.consumer.js';
import { campaignBookingProgressSubscriptions } from '../../src/modules/campaign/campaign-report-progress.consumer.js';
import { inventoryAutoDeductSubscription } from '../../src/modules/inventory/auto-deduct.consumer.js';
import { WORKER_SUBSCRIPTIONS } from '../../src/platform/queue/worker.module.js';
import { fixture, json, sql, withTenant } from './appointments-write.fixture.js';

const GOLDEN = {
  appointmentId: uuidv7(),
  customerId: uuidv7(),
  serviceId: uuidv7(),
  branchId: uuidv7(),
};
const progressSubscription = campaignBookingProgressSubscriptions.find(
  ({ type }) => type === 'appointment.completed',
)!;
const workerSubscriptions = WORKER_SUBSCRIPTIONS.filter(
  ({ type }) => type === 'appointment.completed',
);
const subscriptions = [
  { name: 'campaign trigger', subscription: appointmentCompletedSubscription },
  { name: 'campaign booking progress', subscription: progressSubscription },
  { name: 'inventory auto-deduct', subscription: inventoryAutoDeductSubscription },
  { name: 'worker', subscription: workerSubscriptions[0]! },
];

describe('appointment.completed v1 subscription contract', () => {
  it.each(subscriptions)('$name pins the event type and version', ({ subscription }) => {
    expect(subscription).toBeDefined();
    expect(subscription.type).toBe('appointment.completed');
    expect(subscription.version).toBe(1);
  });

  it.each(subscriptions)('$name accepts exactly four UUID ids', ({ subscription }) => {
    expect(subscription.schema.safeParse(GOLDEN).success).toBe(true);
  });

  it.each(['appointmentId', 'customerId', 'serviceId', 'branchId'] as const)(
    'rejects a payload missing %s in every subscription',
    (key) => {
      const payload: Partial<typeof GOLDEN> = { ...GOLDEN };
      delete payload[key];
      for (const { name, subscription } of subscriptions) {
        expect(subscription.schema.safeParse(payload).success, name).toBe(false);
      }
    },
  );

  it.each(['customerName', 'performerUserId', 'warehouseId', 'deductionStatus', 'extra'])(
    'rejects the extra key %s in every subscription',
    (key) => {
      const payload = { ...GOLDEN, [key]: uuidv7() };
      for (const { name, subscription } of subscriptions) {
        expect(subscription.schema.safeParse(payload).success, name).toBe(false);
      }
    },
  );

  it.each([
    ['a non-UUID appointmentId', { ...GOLDEN, appointmentId: 'not-a-uuid' }],
    ['a null customerId', { ...GOLDEN, customerId: null }],
  ] as const)('rejects %s in every subscription', (_name, payload) => {
    for (const { name, subscription } of subscriptions) {
      expect(subscription.schema.safeParse(payload).success, name).toBe(false);
    }
  });

  it('registers exactly one worker subscription for appointment.completed', () => {
    expect(workerSubscriptions).toHaveLength(1);
  });
});

describe('appointment.completed v1 outbox contract', () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  let id: string;
  const setStatus = (status: string) =>
    withTenant(f.tenant, async (tx) => {
      const start = new Date(Date.now() - 3600000);
      await tx.execute(
        sql`UPDATE appointments SET status=${status}, starts_at=${start}, ends_at=${new Date(+start + 1800000)}, blocked_until=${new Date(+start + 2100000)}, proposed_starts_at=${start}, proposed_ends_at=${new Date(+start + 1800000)}, proposed_expires_at=${start} WHERE id=${id}`,
      );
    });
  const completedEvents = () =>
    withTenant(f.tenant, async (tx) => {
      const { rows } = await tx.execute<{
        id: string;
        payload_version: number;
        payload: Record<string, unknown>;
      }>(sql`SELECT id::text AS id, payload_version, payload FROM outbox_events
        WHERE event_type = 'appointment.completed' AND payload->>'appointmentId' = ${id}`);
      return rows;
    });

  beforeAll(async () => {
    f = await fixture();
  });
  afterAll(async () => {
    await f?.close();
  });

  it('emits one deterministic id-only event on completion and rejects a replay', async () => {
    const created = await f.call('owner', 'POST', '/appointments', f.body);
    expect(created.status, created.text).toBe(200);
    id = json(created.text).id as string;
    await setStatus('in_progress');
    expect(await completedEvents()).toEqual([]);

    const completed = await f.call('owner', 'POST', `/appointments/${id}/complete`, { version: 1 });
    expect(completed.status, completed.text).toBe(200);
    expect(json(completed.text)).toMatchObject({ id, status: 'completed', version: 2 });

    const events = await completedEvents();
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.payload_version).toBe(1);
    expect(Object.keys(event.payload).sort()).toEqual([
      'appointmentId',
      'branchId',
      'customerId',
      'serviceId',
    ]);
    expect(event.payload).toEqual({
      appointmentId: id,
      customerId: f.customer,
      serviceId: f.service,
      branchId: f.branch,
    });
    for (const value of Object.values(event.payload)) {
      expect(value).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    }
    expect(JSON.stringify(event.payload)).not.toContain('Private');
    expect(event.id).toBe(uuidv5(`${id.toLowerCase()}/completed`, uuidv5.URL));
    expect(appointmentCompletedSubscription.schema.parse(event.payload)).toEqual(event.payload);
    expect(progressSubscription.schema.parse(event.payload)).toEqual(event.payload);

    const replay = await f.call('owner', 'POST', `/appointments/${id}/complete`, { version: 2 });
    expect(replay.status, replay.text).toBe(409);
    expect(json(replay.text).code).toBe('INVALID_TRANSITION');
    const replayEvents = await completedEvents();
    expect(replayEvents).toHaveLength(1);
    expect(replayEvents).toEqual(events);
  });
});
