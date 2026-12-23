// S32-07: per tenant and Vietnam day, from 00:05, close what is left of the overdue grants as
// `system` (`grant_close`/`expired`, audited in the same transaction). Balances are already right
// without it; the job only writes the ledger. Suspended tenants and archived branches are included:
// this is bookkeeping, not a staff or customer action.
import { createLogger, LOG, type AppLogger } from '@spamkt/logger';
import { localDateTimeToUtcMs, utcMsToLocal } from '@spamkt/shared';
import { v5 as uuidv5 } from 'uuid';
import { withTenant } from '../../../platform/db/index.js';
import { enqueue, type JobHandlers, type JobRunner } from '../../../platform/queue/index.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { expiredOpenGrantIds } from './customer-balance-ledger.repository.js';
import { CustomerBalanceLedgerService } from './customer-balance-ledger.service.js';

export const CUSTOMER_BALANCE_EXPIRY_JOB = 'customer_balance.expire';
export const CUSTOMER_BALANCE_EXPIRY_BATCH = 200;

/** 00:05 in Vietnam of `day` (YYYY-MM-DD), UTC ms. */
export const grantExpiryStart = (day: string): number => localDateTimeToUtcMs(day, 5);

/** The Vietnam day whose run is due at `ms`; null before its 00:05. */
export function dueGrantExpiryDay(ms: number): string | null {
  const day = utcMsToLocal(ms).date;
  return ms >= grantExpiryStart(day) ? day : null;
}

export const grantExpiryJobId = (tenantId: string, day: string): string =>
  uuidv5(`${tenantId.toLowerCase()}/grant-expiry/${day}`, uuidv5.URL);

/** At most one job per tenant and day; false when it already exists. */
export async function enqueueCustomerBalanceExpiry(
  tenantId: string,
  day: string,
): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const request = {
      tenantId,
      type: CUSTOMER_BALANCE_EXPIRY_JOB,
      version: 1,
      data: { day },
    } as const;
    const jobId = grantExpiryJobId(tenantId, day);
    return (await enqueue(tx, request, undefined, { jobId })).enqueued;
  });
}

export function createCustomerBalanceExpiryHandlers(
  deps: {
    now?: () => number;
    logger?: AppLogger;
    ledger?: CustomerBalanceLedgerService;
    batch?: number;
  } = {},
): JobHandlers {
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? createLogger('warn');
  const ledger = deps.ledger ?? new CustomerBalanceLedgerService(new AuditWriter());
  const batch = deps.batch ?? CUSTOMER_BALANCE_EXPIRY_BATCH;
  const runner: JobRunner = {
    async run(data, job) {
      const start = grantExpiryStart(String(data.day));
      const at = now();
      if (at < start) return job.delay(start - at);
      // The day of the run, not of the job: a late job also closes what became overdue since.
      const today = utcMsToLocal(at).date;
      let after: string | undefined;
      for (;;) {
        const ids = await job.inTenant((tx) => expiredOpenGrantIds(tx, today, after, batch));
        for (const grantId of ids) {
          // One transaction per grant: a failure rolls back that grant only.
          try {
            await job.inTenant((tx) =>
              ledger.closeGrant(tx, { kind: 'system' }, { grantId, reason: 'expired' }),
            );
          } catch {
            logger.warn(LOG.requestFailed, {
              code: 'GRANT_EXPIRY_FAILED',
              count: 1,
              tenantId: job.tenantId,
              requestId: job.jobId,
            });
          }
        }
        if (ids.length < batch) return;
        after = ids[ids.length - 1];
      }
    },
  };
  return { [CUSTOMER_BALANCE_EXPIRY_JOB]: { 1: runner } };
}

export const CUSTOMER_BALANCE_EXPIRY_HANDLERS: JobHandlers = createCustomerBalanceExpiryHandlers();
