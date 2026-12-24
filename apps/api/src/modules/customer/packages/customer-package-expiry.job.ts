// S31-04: once a Vietnam day, from 00:05, each tenant closes its overdue customer packages. A
// session done in time is taken first (any age), then each package is closed in its own tenant
// transaction: ledger rows, status, audit entry and `package.expired` commit together. Safe to
// replay; a run that comes late closes everything overdue by then. No subscriber for
// `package.expired`.
// S31-06: first, the same run marks each active package once 7 and once 1 days before its last day
// and records `package.expiring` with the mark, in one transaction per package.
// Payloads and audit carry ids, numbers and dates only; logs carry no customer data.
import { createLogger, LOG, type AppLogger } from '@spamkt/logger';
import {
  localDateTimeToUtcMs,
  PACKAGE_EXPIRING_MARKS,
  PACKAGE_EXPIRING_WINDOWS,
  type PackageExpiringMark,
  utcMsToLocal,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import {
  enqueue,
  type JobContext,
  type JobHandlers,
  type JobRunner,
} from '../../../platform/queue/index.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { autoUseAndAudit } from './customer-package-auto-use.js';
import {
  PACKAGE_EXPIRING_EVENT,
  PACKAGE_EXPIRING_VERSION,
  type PackageExpiringEvent,
} from './customer-package-events.js';
import {
  expirePackage,
  type ExpireResult,
  pendingAutoUseSql,
} from './customer-package-ledger.repository.js';

const audit = new AuditWriter();
const EXPIRY_MINUTE = 5;
const BATCH = 200;

export const packageExpiryStart = (day: string) => localDateTimeToUtcMs(day, EXPIRY_MINUTE);

/** The Vietnam day whose run is due at `ms`; null between midnight and 00:05. */
export function duePackageExpiryDay(ms: number): string | null {
  const today = utcMsToLocal(ms).date;
  return ms >= packageExpiryStart(today) ? today : null;
}

export const packageExpiryJobId = (tenantId: string, day: string) =>
  uuidv5(`${tenantId.toLowerCase()}/package-expiry/${day}`, uuidv5.URL);

/** At most one job per tenant and day; false when it already exists. */
export async function enqueueCustomerPackageExpiry(
  tenantId: string,
  day: string,
): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const written = await enqueue(
      tx,
      { tenantId, type: 'customer_package.expire', version: 1, data: { day } },
      undefined,
      { jobId: packageExpiryJobId(tenantId, day) },
    );
    return written.enqueued;
  });
}

type ExpiryJob = JobContext & { inTenant<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };

/** Active packages whose last day is before `today`, by id, after `after`. */
async function overduePackageIds(
  tx: Tx,
  today: string,
  after: string | undefined,
  limit: number,
): Promise<string[]> {
  const next = after === undefined ? sql`` : sql`AND id > ${after}::uuid`;
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id
    FROM customer_packages WHERE status = 'active' AND expires_on < ${today}::date ${next}
    ORDER BY id LIMIT ${limit}`);
  return rows.map((row) => row.id);
}

/** Completed appointments still owing a session to an overdue package, oldest completion first,
 * after the appointment `after`. */
async function pendingAppointmentIds(
  tx: Tx,
  today: string,
  packageId: string | undefined,
  after: string | undefined,
): Promise<string[]> {
  // The cursor stays in SQL: a JS Date would drop the microseconds of the completion time.
  const next =
    after === undefined
      ? sql``
      : sql`AND (done.at, a.id) > ((SELECT min(h.created_at) FROM appointment_status_history h
          WHERE h.appointment_id = ${after}::uuid AND h.to_status = 'completed'), ${after}::uuid)`;
  const { rows } = await tx.execute<{ appointmentId: string }>(
    sql`${pendingAutoUseSql(today, packageId)} ${next} ORDER BY done.at, a.id LIMIT ${BATCH}`,
  );
  return rows.map((row) => row.appointmentId);
}

const MARK_COLUMNS: Record<PackageExpiringMark, SQL> = {
  7: sql`expiring_7_at`,
  1: sql`expiring_1_at`,
};

/** The package is in the window of `mark` on the Vietnam day `today` and not yet marked. */
function owesMark(mark: PackageExpiringMark, today: string): SQL {
  const { min, max } = PACKAGE_EXPIRING_WINDOWS[mark];
  return sql`${MARK_COLUMNS[mark]} IS NULL
    AND expires_on BETWEEN ${today}::date + ${min}::int AND ${today}::date + ${max}::int`;
}

/** Active packages owing a reminder mark on `today`, by id, after `after`. */
async function expiringPackageIds(
  tx: Tx,
  today: string,
  after: string | undefined,
  limit: number,
): Promise<string[]> {
  const next = after === undefined ? sql`` : sql`AND id > ${after}::uuid`;
  const owes = sql.join(
    PACKAGE_EXPIRING_MARKS.map((mark) => sql`(${owesMark(mark, today)})`),
    sql` OR `,
  );
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id
    FROM customer_packages WHERE status = 'active' AND (${owes}) ${next}
    ORDER BY id LIMIT ${limit}`);
  return rows.map((row) => row.id);
}

/** Sets each mark the package owes and records its event, all in the caller's transaction. The
 * conditional UPDATE is what makes a replay or a concurrent run write nothing. `version` stays:
 * a reminder mark is not an edit of the package. */
async function markExpiring(tx: Tx, packageId: string, today: string): Promise<void> {
  for (const mark of PACKAGE_EXPIRING_MARKS) {
    const { rows } = await tx.execute<{ customerId: string; expiresOn: string }>(
      sql`UPDATE customer_packages
        SET ${MARK_COLUMNS[mark]} = clock_timestamp(), updated_at = now()
        WHERE id = ${packageId} AND status = 'active' AND ${owesMark(mark, today)}
        RETURNING customer_id::text AS "customerId", expires_on::text AS "expiresOn"`,
    );
    const row = rows[0];
    if (!row) continue;
    const payload: PackageExpiringEvent = {
      packageId,
      customerId: row.customerId,
      daysBefore: mark,
      expiresOn: row.expiresOn,
    };
    await tx.execute(sql`INSERT INTO outbox_events
        (id, tenant_id, event_type, payload_version, payload)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${PACKAGE_EXPIRING_EVENT},
        ${PACKAGE_EXPIRING_VERSION}, ${JSON.stringify(payload)}::jsonb)`);
  }
}

/** Closes one package and records it, all in the caller's transaction. No automatic use here: it
 * locks packages in expiry order and would deadlock with the lock held on this one. */
async function expireAndRecord(tx: Tx, packageId: string, today: string): Promise<ExpireResult> {
  const result = await expirePackage(tx, packageId, today);
  if (result.status !== 'expired') return result;
  const { customerId, itemCount, expiredSessions } = result;
  await audit.record(tx, {
    action: 'customer.package_expired',
    actor: { kind: 'system' },
    objectId: packageId,
    after: { customerId, itemCount, expiredSessions },
  });
  await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, 'package.expired', 1,
      ${JSON.stringify({ packageId, customerId })}::jsonb)`);
  return result;
}

export function createPackageExpiryHandlers(
  deps: { now?: () => number; logger?: AppLogger } = {},
): JobHandlers {
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? createLogger('warn');

  /** A failing item never stops the rest; the next day's run takes it up again. */
  const isolated = async (job: ExpiryJob, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch {
      logger.warn(LOG.requestFailed, {
        code: 'PACKAGE_EXPIRY_FAILED',
        count: 1,
        tenantId: job.tenantId,
        requestId: job.jobId,
      });
    }
  };

  const catchUp = async (job: ExpiryJob, today: string, packageId?: string) => {
    let after: string | undefined;
    for (;;) {
      const ids = await job.inTenant((tx) => pendingAppointmentIds(tx, today, packageId, after));
      for (const id of ids) {
        await isolated(job, () => job.inTenant((tx) => autoUseAndAudit(tx, id)));
      }
      if (ids.length < BATCH) return;
      after = ids.at(-1);
    }
  };

  const remind = async (job: ExpiryJob, today: string) => {
    let after: string | undefined;
    for (;;) {
      const ids = await job.inTenant((tx) => expiringPackageIds(tx, today, after, BATCH));
      for (const id of ids) {
        await isolated(job, () => job.inTenant((tx) => markExpiring(tx, id, today)));
      }
      if (ids.length < BATCH) return;
      after = ids.at(-1);
    }
  };

  const close = async (job: ExpiryJob, packageId: string, today: string) => {
    const expire = () => job.inTenant((tx) => expireAndRecord(tx, packageId, today));
    if ((await expire()).status !== 'pending') return;
    // A completion committed since the catch-up: take its session, then try once more.
    await catchUp(job, today, packageId);
    await expire();
  };

  const runner: JobRunner = {
    async run(data, job) {
      const start = packageExpiryStart(String(data.day));
      const at = now();
      if (at < start) return job.delay(start - at);
      // The day of the run, not of the job: a late job closes what is overdue now.
      const today = utcMsToLocal(at).date;

      await remind(job, today);

      const due = await job.inTenant((tx) => overduePackageIds(tx, today, undefined, 1));
      if (due.length === 0) return;
      await catchUp(job, today);

      let after: string | undefined;
      for (;;) {
        const ids = await job.inTenant((tx) => overduePackageIds(tx, today, after, BATCH));
        for (const id of ids) await isolated(job, () => close(job, id, today));
        if (ids.length < BATCH) return;
        after = ids.at(-1);
      }
    },
  };
  return { 'customer_package.expire': { 1: runner } };
}

export const CUSTOMER_PACKAGE_EXPIRY_HANDLERS: JobHandlers = createPackageExpiryHandlers();
