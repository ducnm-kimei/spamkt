// S28-06 (CLAUDE.md invariant 1, exception 3): the api process enqueues the past-due job of every
// tenant. spa_platform only lists tenant ids; each enqueue runs in that tenant's own withTenant and
// the work itself is a worker job. The job id is per tenant and period, so several api processes or
// frequent ticks add nothing. Logs carry a fixed code and a count, never an id or an error.
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { withPlatform } from '../../../platform/db/index.js';

export interface PastDueTickDeps {
  listTenants(): Promise<string[]>;
  enqueueFor(tenantId: string): Promise<boolean>;
}

/** One tenant after the other; a failing tenant never stops the rest. */
export async function tickPastDue(deps: PastDueTickDeps) {
  const tenants = await deps.listTenants();
  let enqueued = 0;
  let failed = 0;
  for (const tenantId of tenants) {
    try {
      if (await deps.enqueueFor(tenantId)) enqueued += 1;
    } catch {
      failed += 1;
    }
  }
  return { tenants: tenants.length, enqueued, failed };
}

/** Every tenant, suspended ones included (spa_platform is granted the column `id`). */
export const listAllTenantIds = (): Promise<string[]> =>
  withPlatform(async (tx) =>
    (
      await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM tenants ORDER BY id`)
    ).rows.map((row) => row.id),
  );

export const createPastDueLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<'booking.past_due_tick', { code: string; failed: number }>(level, destination, {
    service: 'scheduler',
    messages: ['booking.past_due_tick'],
    fields: {
      code: { oneOf: ['list_failed', 'enqueue_failed'] },
      failed: { int: [0, 99_999_999] },
    },
  } as const);

export class AppointmentPastDueScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private stopping = false;

  constructor(
    private readonly deps: PastDueTickDeps,
    private readonly intervalMs: number,
    private readonly logger: ReturnType<typeof createPastDueLogger>,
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
      const { failed } = await tickPastDue({
        listTenants: () => this.deps.listTenants(),
        enqueueFor: async (id) => !this.stopping && this.deps.enqueueFor(id),
      });
      if (failed > 0) this.logger.warn('booking.past_due_tick', { code: 'enqueue_failed', failed });
    } catch {
      this.logger.warn('booking.past_due_tick', { code: 'list_failed', failed: 0 });
    }
  }
}
