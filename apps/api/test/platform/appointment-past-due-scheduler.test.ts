// S28-06: the API scheduler that enqueues the past-due job per tenant. It never ticks the real
// tenant list with the real enqueue: that would write jobs for every tenant of the test database.
import { NestFactory } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { enqueueAppointmentPastDue } from '../../src/modules/booking/appointment-past-due.job.js';
import {
  AppointmentPastDueScheduler,
  createPastDueLogger,
  listAllTenantIds,
  tickPastDue,
} from '../../src/modules/platform/scheduler/appointment-past-due.scheduler.js';
import { PastDueSchedulerModule } from '../../src/modules/platform/scheduler/past-due-scheduler.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { setTenantStatus } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(async () => {
  await closeDatabase();
});
afterEach(() => {
  vi.useRealTimers();
});

const jobs = (tenantId: string) =>
  withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute(sql`SELECT 1 FROM outbox_events
          WHERE event_type='queue.job' AND payload->>'type'='booking.appointment_past_due'`)
      ).rows.length,
  );

it('lists every tenant, suspended ones included', async () => {
  const tenant = await createTestTenant();
  await setTenantStatus(tenant, 'suspended');
  try {
    expect(await listAllTenantIds()).toContain(tenant);
  } finally {
    await setTenantStatus(tenant, 'active');
  }
});

it('enqueues one job per tenant and period', async () => {
  const tenants = [await createTestTenant(), await createTestTenant()];
  const deps = { listTenants: async () => tenants, enqueueFor: enqueueAppointmentPastDue };
  // Both ticks must fall in one 900 s bucket of the database clock: wait out a near boundary.
  const left = await withTenant(
    tenants[0]!,
    async (tx) =>
      (
        await tx.execute<{ ms: number }>(sql`SELECT
          (900000 - mod((extract(epoch FROM clock_timestamp())*1000)::bigint, 900000))::float8 AS ms`)
      ).rows[0]!.ms,
  );
  if (left < 3_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
  expect(await tickPastDue(deps)).toEqual({ tenants: 2, enqueued: 2, failed: 0 });
  expect(await tickPastDue(deps)).toEqual({ tenants: 2, enqueued: 0, failed: 0 });
  for (const tenant of tenants) expect(await jobs(tenant)).toBe(1);
});

it('goes on with the next tenant when one fails', async () => {
  const enqueueFor = vi.fn(async (tenantId: string) => {
    if (tenantId === 'a') throw new Error('TEST_FAILURE');
    return true;
  });
  expect(await tickPastDue({ listTenants: async () => ['a', 'b'], enqueueFor })).toEqual({
    tenants: 2,
    enqueued: 1,
    failed: 1,
  });
  expect(enqueueFor.mock.calls).toEqual([['a'], ['b']]);
});

it('never overlaps ticks and stops after destroy', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const listTenants = vi.fn(
    () => new Promise<string[]>((resolve) => (finish = () => resolve(['a']))),
  );
  const enqueueFor = vi.fn(async () => true);
  const scheduler = new AppointmentPastDueScheduler(
    { listTenants, enqueueFor },
    1_000,
    createPastDueLogger('silent'),
  );
  scheduler.onApplicationBootstrap();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(listTenants).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(listTenants).toHaveBeenCalledTimes(2);
  let destroyed = false;
  const destroy = scheduler.onModuleDestroy().then(() => (destroyed = true));
  await vi.advanceTimersByTimeAsync(0);
  expect(destroyed).toBe(false);
  finish();
  await destroy;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listTenants).toHaveBeenCalledTimes(2);
  // The tick that was in flight at destroy enqueued nothing more.
  expect(enqueueFor).toHaveBeenCalledTimes(1);
});

it('logs fixed codes only when the list or an enqueue fails', async () => {
  const lines: string[] = [];
  const logger = createPastDueLogger('warn', { write: (line) => void lines.push(String(line)) });
  const listFails = new AppointmentPastDueScheduler(
    { listTenants: async () => Promise.reject(new Error('PRIVATE')), enqueueFor: async () => true },
    60_000,
    logger,
  );
  listFails.onApplicationBootstrap();
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  await listFails.onModuleDestroy();
  const enqueueFails = new AppointmentPastDueScheduler(
    {
      listTenants: async () => ['a'],
      enqueueFor: async () => Promise.reject(new Error('PRIVATE')),
    },
    60_000,
    logger,
  );
  enqueueFails.onApplicationBootstrap();
  await vi.waitFor(() => expect(lines).toHaveLength(2));
  await enqueueFails.onModuleDestroy();
  expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
    expect.objectContaining({ msg: 'booking.past_due_tick', code: 'list_failed' }),
    expect.objectContaining({ msg: 'booking.past_due_tick', code: 'enqueue_failed', failed: 1 }),
  ]);
  expect(lines.join('')).not.toContain('PRIVATE');
});

it('starts from the Nest module', async () => {
  const listTenants = vi.fn(async () => []);
  const context = await NestFactory.createApplicationContext(
    PastDueSchedulerModule.forRoot({ listTenants, enqueueFor: async () => true }),
    { logger: false },
  );
  try {
    expect(listTenants).toHaveBeenCalled();
  } finally {
    await context.close();
  }
});
