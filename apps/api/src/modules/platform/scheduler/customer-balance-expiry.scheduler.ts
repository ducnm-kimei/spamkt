// S32-07 (CLAUDE.md invariant 1, exception 3): the api process enqueues the daily grant expiry of
// every tenant from 00:05 in Vietnam. spa_platform only lists tenant ids; each enqueue runs in that
// tenant's own withTenant and the work itself is a worker job. The job id is per tenant and day, so
// several api processes or frequent ticks add nothing. Logs carry a fixed code and a count, never an
// id or an error.
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { dueGrantExpiryDay } from '../../customer/billing/customer-balance-expiry.job.js';
import { tickPastDue } from './appointment-past-due.scheduler.js';

export interface BalanceExpiryTickDeps {
  listTenants(): Promise<string[]>;
  enqueueFor(tenantId: string, day: string): Promise<boolean>;
  now(): number;
}

/** Null before 00:05 (nothing is listed); a failing tenant never stops the rest. */
export async function tickBalanceExpiry(deps: BalanceExpiryTickDeps) {
  const day = dueGrantExpiryDay(deps.now());
  if (day === null) return null;
  return tickPastDue({
    listTenants: () => deps.listTenants(),
    enqueueFor: (tenantId) => deps.enqueueFor(tenantId, day),
  });
}

export const createBalanceExpiryLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<'customer.balance_expiry_tick', { code: string; failed: number }>(
    level,
    destination,
    {
      service: 'scheduler',
      messages: ['customer.balance_expiry_tick'],
      fields: {
        code: { oneOf: ['list_failed', 'enqueue_failed'] },
        failed: { int: [0, 99_999_999] },
      },
    } as const,
  );

export class CustomerBalanceExpiryScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private stopping = false;

  constructor(
    private readonly deps: BalanceExpiryTickDeps,
    private readonly intervalMs: number,
    private readonly logger: ReturnType<typeof createBalanceExpiryLogger>,
  ) {}

  /** The first tick is not awaited: startup does not depend on it. */
  onApplicationBootstrap(): void {
    this.run();
    this.timer = setInterval(() => this.run(), this.intervalMs);
    this.timer.unref();
  }

  /** Waits for the tick in flight, which skips the tenants it has not reached yet. */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    await this.inFlight;
  }

  private run(): void {
    if (this.inFlight) return;
    this.inFlight = this.tick().finally(() => {
      this.inFlight = undefined;
    });
  }

  private async tick(): Promise<void> {
    try {
      const result = await tickBalanceExpiry({
        listTenants: () => this.deps.listTenants(),
        enqueueFor: async (id, day) => !this.stopping && this.deps.enqueueFor(id, day),
        now: () => this.deps.now(),
      });
      if (result !== null && result.failed > 0)
        this.logger.warn('customer.balance_expiry_tick', {
          code: 'enqueue_failed',
          failed: result.failed,
        });
    } catch {
      this.logger.warn('customer.balance_expiry_tick', { code: 'list_failed', failed: 0 });
    }
  }
}
