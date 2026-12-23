// S32-07: the API scheduler that enqueues the daily grant expiry per tenant from 00:05 in Vietnam.
// Fake dependencies only, no database: it never lists or enqueues for real tenants.
import { NestFactory } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import {
  dueGrantExpiryDay,
  grantExpiryJobId,
  grantExpiryStart,
} from '../../src/modules/customer/billing/customer-balance-expiry.job.js';
import { CustomerBalanceExpirySchedulerModule } from '../../src/modules/platform/scheduler/customer-balance-expiry-scheduler.module.js';
import {
  createBalanceExpiryLogger,
  CustomerBalanceExpiryScheduler,
  tickBalanceExpiry,
} from '../../src/modules/platform/scheduler/customer-balance-expiry.scheduler.js';

const DAY = '2026-12-23';
/** 00:05 of DAY in Vietnam (UTC+7). */
const START = Date.parse('2026-12-22T17:05:00Z');
const MINUTE = 60_000;

describe('tickBalanceExpiry', () => {
  it('knows when a day is due', () => {
    expect(grantExpiryStart(DAY)).toBe(START);
    expect(dueGrantExpiryDay(START)).toBe(DAY);
    expect(dueGrantExpiryDay(START - 1)).toBeNull();
  });

  it('does nothing at 00:04, without even listing the tenants', async () => {
    const listTenants = vi.fn(async () => ['a']);
    const enqueueFor = vi.fn(async () => true);

    expect(
      await tickBalanceExpiry({ listTenants, enqueueFor, now: () => START - MINUTE }),
    ).toBeNull();
    expect(listTenants).not.toHaveBeenCalled();
    expect(enqueueFor).not.toHaveBeenCalled();
  });

  it('enqueues every tenant once with the day of Vietnam from 00:05', async () => {
    const enqueueFor = vi.fn(async () => true);

    expect(
      await tickBalanceExpiry({
        listTenants: async () => ['a', 'b'],
        enqueueFor,
        now: () => START,
      }),
    ).toEqual({ tenants: 2, enqueued: 2, failed: 0 });
    expect(enqueueFor.mock.calls).toEqual([
      ['a', DAY],
      ['b', DAY],
    ]);
  });

  it('goes on with the next tenant when one fails', async () => {
    const enqueueFor = vi.fn(async (tenantId: string) => {
      if (tenantId === 'a') throw new Error('TEST_FAILURE');
      return true;
    });

    expect(
      await tickBalanceExpiry({
        listTenants: async () => ['a', 'b'],
        enqueueFor,
        now: () => START,
      }),
    ).toEqual({ tenants: 2, enqueued: 1, failed: 1 });
  });

  it('keys the job by tenant and day', () => {
    const tenant = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
    const other = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
    expect(grantExpiryJobId(tenant, DAY)).toBe(grantExpiryJobId(tenant.toUpperCase(), DAY));
    expect(grantExpiryJobId(tenant, DAY)).not.toBe(grantExpiryJobId(tenant, '2026-12-24'));
    expect(grantExpiryJobId(tenant, DAY)).not.toBe(grantExpiryJobId(other, DAY));
  });
});

describe('CustomerBalanceExpiryScheduler', () => {
  it('logs fixed codes only when the list or an enqueue fails', async () => {
    const lines: string[] = [];
    const logger = createBalanceExpiryLogger('warn', {
      write: (line) => void lines.push(String(line)),
    });
    const listFails = new CustomerBalanceExpiryScheduler(
      {
        listTenants: async () => Promise.reject(new Error('PRIVATE')),
        enqueueFor: async () => true,
        now: () => START,
      },
      MINUTE,
      logger,
    );
    listFails.onApplicationBootstrap();
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    await listFails.onModuleDestroy();
    const enqueueFails = new CustomerBalanceExpiryScheduler(
      {
        listTenants: async () => ['a'],
        enqueueFor: async () => Promise.reject(new Error('PRIVATE')),
        now: () => START,
      },
      MINUTE,
      logger,
    );
    enqueueFails.onApplicationBootstrap();
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    await enqueueFails.onModuleDestroy();

    expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
      expect.objectContaining({ msg: 'customer.balance_expiry_tick', code: 'list_failed' }),
      expect.objectContaining({
        msg: 'customer.balance_expiry_tick',
        code: 'enqueue_failed',
        failed: 1,
      }),
    ]);
    expect(lines.join('')).not.toContain('PRIVATE');
  });

  it('starts from the Nest module', async () => {
    const listTenants = vi.fn(async () => []);
    const context = await NestFactory.createApplicationContext(
      CustomerBalanceExpirySchedulerModule.forRoot({
        listTenants,
        enqueueFor: async () => true,
        now: () => START,
      }),
      { logger: false },
    );
    try {
      expect(listTenants).toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });
});
