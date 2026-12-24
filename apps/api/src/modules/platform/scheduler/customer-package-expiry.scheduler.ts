// S31-04 (CLAUDE.md invariant 1, exception 3): from 00:05 in Vietnam the api process enqueues the
// package expiry job of every tenant. As the past-due scheduler: spa_platform only lists tenant
// ids, each enqueue runs in that tenant's own withTenant, the work is a worker job. The job id is
// per tenant and day, so ticks add nothing and a process that was down catches up on start. Logs
// carry a fixed code and a count, never an id or an error.
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { duePackageExpiryDay } from '../../customer/packages/customer-package-expiry.job.js';
import { tickPastDue } from './appointment-past-due.scheduler.js';

export interface PackageExpiryTickDeps {
  listTenants(): Promise<string[]>;
  enqueueFor(tenantId: string, day: string): Promise<boolean>;
  now(): number;
}

/** null before 00:05 (no tenant is listed). A failing tenant never stops the rest. */
export async function tickPackageExpiry(deps: PackageExpiryTickDeps) {
  const day = duePackageExpiryDay(deps.now());
  if (day === null) return null;
  return tickPastDue({
    listTenants: () => deps.listTenants(),
    enqueueFor: (tenantId) => deps.enqueueFor(tenantId, day),
  });
}

export const createPackageExpiryLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<'customer.package_expiry_tick', { code: string; failed: number }>(
    level,
    destination,
    {
      service: 'scheduler',
      messages: ['customer.package_expiry_tick'],
      fields: {
        code: { oneOf: ['list_failed', 'enqueue_failed'] },
        failed: { int: [0, 99_999_999] },
      },
    } as const,
  );

export class CustomerPackageExpiryScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private stopping = false;

  constructor(
    private readonly deps: PackageExpiryTickDeps,
    private readonly intervalMs: number,
    private readonly logger: ReturnType<typeof createPackageExpiryLogger>,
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
      const result = await tickPackageExpiry({
        listTenants: () => this.deps.listTenants(),
        enqueueFor: async (id, day) => !this.stopping && this.deps.enqueueFor(id, day),
        now: () => this.deps.now(),
      });
      const failed = result?.failed ?? 0;
      if (failed > 0) {
        this.logger.warn('customer.package_expiry_tick', { code: 'enqueue_failed', failed });
      }
    } catch {
      this.logger.warn('customer.package_expiry_tick', { code: 'list_failed', failed: 0 });
    }
  }
}
