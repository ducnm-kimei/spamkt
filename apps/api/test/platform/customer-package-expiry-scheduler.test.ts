// S31-04: the API scheduler that enqueues the package expiry job per tenant and day. As the
// past-due scheduler test, it never ticks the real tenant list with the real enqueue: that would
// write jobs for every tenant of the test database.
import { NestFactory } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { enqueueCustomerPackageExpiry } from '../../src/modules/customer/packages/customer-package-expiry.job.js';
import { CustomerPackageExpirySchedulerModule } from '../../src/modules/platform/scheduler/customer-package-expiry-scheduler.module.js';
import {
  createPackageExpiryLogger,
  CustomerPackageExpiryScheduler,
  tickPackageExpiry,
} from '../../src/modules/platform/scheduler/customer-package-expiry.scheduler.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(async () => {
  await closeDatabase();
});
afterEach(() => {
  vi.useRealTimers();
});

const DAY = '2020-03-10';
const DUE = Date.parse(`${DAY}T00:05:00+07:00`);
const now = () => DUE;

const jobDays = (tenantId: string) =>
  withTenant(tenantId, async (tx) =>
    (
      await tx.execute<{ day: string }>(sql`SELECT payload->'data'->>'day' AS day FROM outbox_events
        WHERE event_type = 'queue.job' AND payload->>'type' = 'customer_package.expire'`)
    ).rows.map((row) => row.day),
  );

it('lists no tenant before 00:05', async () => {
  const listTenants = vi.fn(async () => ['a']);
  const enqueueFor = vi.fn(async () => true);
  expect(await tickPackageExpiry({ listTenants, enqueueFor, now: () => DUE - 1 })).toBeNull();
  expect(listTenants).not.toHaveBeenCalled();
  expect(enqueueFor).not.toHaveBeenCalled();
});

it('enqueues one job per tenant and day, later ticks add none', async () => {
  const tenants = [await createTestTenant(), await createTestTenant()];
  const deps = {
    listTenants: async () => tenants,
    enqueueFor: enqueueCustomerPackageExpiry,
    now,
  };
  expect(await tickPackageExpiry(deps)).toEqual({ tenants: 2, enqueued: 2, failed: 0 });
  expect(await tickPackageExpiry(deps)).toEqual({ tenants: 2, enqueued: 0, failed: 0 });
  for (const tenant of tenants) expect(await jobDays(tenant)).toEqual([DAY]);
});

it('goes on with the next tenant when one fails', async () => {
  const enqueueFor = vi.fn(async (tenantId: string) => {
    if (tenantId === 'a') throw new Error('TEST_FAILURE');
    return true;
  });
  const result = await tickPackageExpiry({
    listTenants: async () => ['a', 'b'],
    enqueueFor,
    now,
  });
  expect(result).toEqual({ tenants: 2, enqueued: 1, failed: 1 });
  expect(enqueueFor.mock.calls).toEqual([
    ['a', DAY],
    ['b', DAY],
  ]);
});

it('never overlaps ticks and stops after destroy', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const listTenants = vi.fn(
    () => new Promise<string[]>((resolve) => (finish = () => resolve(['a']))),
  );
  const enqueueFor = vi.fn(async () => true);
  const scheduler = new CustomerPackageExpiryScheduler(
    { listTenants, enqueueFor, now },
    1_000,
    createPackageExpiryLogger('silent'),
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
  const logger = createPackageExpiryLogger('warn', {
    write: (line) => void lines.push(String(line)),
  });
  const listFails = new CustomerPackageExpiryScheduler(
    {
      listTenants: async () => Promise.reject(new Error('PRIVATE')),
      enqueueFor: async () => true,
      now,
    },
    60_000,
    logger,
  );
  listFails.onApplicationBootstrap();
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  await listFails.onModuleDestroy();
  const enqueueFails = new CustomerPackageExpiryScheduler(
    {
      listTenants: async () => ['a'],
      enqueueFor: async () => Promise.reject(new Error('PRIVATE')),
      now,
    },
    60_000,
    logger,
  );
  enqueueFails.onApplicationBootstrap();
  await vi.waitFor(() => expect(lines).toHaveLength(2));
  await enqueueFails.onModuleDestroy();
  expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
    expect.objectContaining({ msg: 'customer.package_expiry_tick', code: 'list_failed' }),
    expect.objectContaining({
      msg: 'customer.package_expiry_tick',
      code: 'enqueue_failed',
      failed: 1,
    }),
  ]);
  expect(lines.join('')).not.toContain('PRIVATE');
});

it('starts from the Nest module', async () => {
  const listTenants = vi.fn(async () => []);
  const context = await NestFactory.createApplicationContext(
    CustomerPackageExpirySchedulerModule.forRoot({
      listTenants,
      enqueueFor: async () => true,
      now,
    }),
    { logger: false },
  );
  try {
    expect(listTenants).toHaveBeenCalled();
  } finally {
    await context.close();
  }
});
