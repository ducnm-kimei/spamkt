// S13-01a: core of the per-item usage ledger of customer packages (migration 0108, erd.md §18).
// Runs in the caller's withTenant; the caller checks permission and scope. Raw SQL with explicit
// columns (spa_app column grants). Lock order: package row, then its item rows by id, then (S33-01,
// in the postGrant / closeGrant callbacks of a conversion) lockCustomerBilling. No appointment
// writes; balance rows and audit entries are the caller's.
import {
  APPOINTMENT_STATUSES,
  CUSTOMER_PACKAGE_ERROR_CODES,
  type CustomerPackageStatus,
  isTerminalStatus,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { customerLineage } from '../customer-merge.repository.js';

/** How far back the hourly catch-up looks for completions whose automatic use was missed. */
export const RECONCILE_WINDOW_MS = 48 * 3_600_000;

const uuid = z.uuid();
const tenant = sql`current_setting('app.tenant_id')::uuid`;
const vnDate = (at: SQL) => sql`(${at} AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;

const list = async <T extends Record<string, unknown>>(tx: Tx, q: SQL) =>
  (await tx.execute<T>(q)).rows;

/** Sessions used of one item: uses minus reversals. `itemId` must not reference an alias `u`. */
export const usedSessionsSql = (itemId: SQL) => sql`(SELECT (
    count(*) FILTER (WHERE u.kind IN ('auto', 'manual_use'))
    - count(*) FILTER (WHERE u.kind = 'manual_reversal'))::int
  FROM customer_package_usages u
  WHERE u.tenant_id = ${tenant} AND u.package_item_id = ${itemId})`;

/** Sessions forfeited by the expiry of one item (0 while not expired). `itemId` must not
 * reference an alias `u`. */
export const expiredSessionsSql = (itemId: SQL) => sql`(SELECT coalesce(sum(u.sessions), 0)::int
  FROM customer_package_usages u
  WHERE u.tenant_id = ${tenant} AND u.package_item_id = ${itemId} AND u.kind = 'expiry')`;

/** Sessions of one item turned into balance (S33-01): conversions minus their reversals. `itemId`
 * must not reference an alias `u`. */
export const convertedSessionsSql = (itemId: SQL) => sql`(SELECT (
    coalesce(sum(u.sessions) FILTER (WHERE u.kind = 'conversion'), 0)
    - coalesce(sum(u.sessions) FILTER (WHERE u.kind = 'conversion_reversal'), 0))::int
  FROM customer_package_usages u
  WHERE u.tenant_id = ${tenant} AND u.package_item_id = ${itemId})`;

/** Sessions of one item no longer available for a use: used plus converted. */
export const takenSessionsSql = (itemId: SQL) =>
  sql`(${usedSessionsSql(itemId)} + ${convertedSessionsSql(itemId)})`;

export type LockedPackage = {
  id: string;
  customerId: string;
  branchId: string | null;
  status: CustomerPackageStatus;
  version: number;
  /** expires_on is before today in Vietnam. */
  expired: boolean;
};

export async function lockPackage(tx: Tx, id: string): Promise<LockedPackage | undefined> {
  if (!uuid.safeParse(id).success) return undefined;
  const [row] = await list<LockedPackage>(
    tx,
    sql`SELECT id, customer_id AS "customerId", branch_id AS "branchId", status, version,
        coalesce(expires_on < ${vnDate(sql`clock_timestamp()`)}, false) AS expired
      FROM customer_packages WHERE id = ${id} FOR UPDATE`,
  );
  return row;
}

export type LockedItem = {
  id: string;
  serviceId: string;
  /** null: a line of a time package, no cap. */
  sessionsIncluded: number | null;
  /** Used plus converted into balance. */
  taken: number;
};

/** Item rows locked by id, then counted in a second statement: its snapshot sees the usages that
 * committed while the locks were awaited. */
export async function lockItems(tx: Tx, packageId: string): Promise<LockedItem[]> {
  await tx.execute(sql`SELECT id FROM customer_package_items WHERE package_id = ${packageId}
    ORDER BY id FOR UPDATE`);
  return list<LockedItem>(
    tx,
    sql`SELECT i.id, i.service_id AS "serviceId", i.sessions_included AS "sessionsIncluded",
        ${takenSessionsSql(sql`i.id`)} AS taken
      FROM customer_package_items i WHERE i.package_id = ${packageId} ORDER BY i.id`,
  );
}

/** An item that can still take a session: no cap (time package), or fewer taken than included. */
const hasSessionSql = sql`(i.sessions_included IS NULL
  OR ${takenSessionsSql(sql`i.id`)} < i.sessions_included)`;

/** completed when every item is used up or converted, else active; version + 1. A cancelled or expired package
 * is left. */
export async function settleStatus(
  tx: Tx,
  packageId: string,
): Promise<CustomerPackageStatus | undefined> {
  const [row] = await list<{ status: CustomerPackageStatus }>(
    tx,
    sql`UPDATE customer_packages p SET status = CASE WHEN EXISTS (
          SELECT 1 FROM customer_package_items i WHERE i.package_id = p.id
            AND ${hasSessionSql})
        THEN 'active' ELSE 'completed' END,
        version = p.version + 1, updated_at = now()
      WHERE p.id = ${packageId} AND p.status NOT IN ('cancelled', 'expired') RETURNING p.status`,
  );
  return row?.status;
}

export type UseRefusal =
  'PACKAGE_NOT_FOUND' | 'ITEM_NOT_FOUND' | 'PACKAGE_NOT_ACTIVE' | 'PACKAGE_EXHAUSTED';
export type ReverseRefusal =
  | 'PACKAGE_NOT_FOUND'
  | 'USAGE_NOT_FOUND'
  | 'PACKAGE_NOT_ACTIVE'
  | 'PACKAGE_USAGE_NOT_REVERSIBLE'
  | 'PACKAGE_USAGE_ALREADY_REVERSED';
export type ConvertRefusal =
  | 'PACKAGE_NOT_FOUND'
  | 'ITEM_NOT_FOUND'
  | 'PACKAGE_NOT_ACTIVE'
  | 'PACKAGE_NOT_CONVERTIBLE'
  | 'PACKAGE_SESSIONS_INSUFFICIENT';
export type LedgerResult<Code> =
  { ok: true; usageId: string; itemId: string } | { ok: false; code: Code };

const refuse = <Code>(code: Code) => ({ ok: false as const, code });
/** Cancelled and expired are final: no use, no reversal. */
const isClosed = (status: CustomerPackageStatus) => status === 'cancelled' || status === 'expired';

export async function useSession(
  tx: Tx,
  input: { packageId: string; itemId: string; reason: string; actorUserId: string },
): Promise<LedgerResult<UseRefusal>> {
  const pkg = await lockPackage(tx, input.packageId);
  if (!pkg) return refuse('PACKAGE_NOT_FOUND');
  if (isClosed(pkg.status)) return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_NOT_ACTIVE);
  const wanted = input.itemId.toLowerCase();
  const item = (await lockItems(tx, pkg.id)).find((i) => i.id === wanted);
  if (!item) return refuse('ITEM_NOT_FOUND');
  if (item.sessionsIncluded !== null && item.taken >= item.sessionsIncluded) {
    return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_EXHAUSTED);
  }
  if (pkg.expired) return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_NOT_ACTIVE);
  const usageId = uuidv7();
  await tx.execute(sql`INSERT INTO customer_package_usages
    (id, tenant_id, package_id, package_item_id, kind, reason, actor_user_id)
    VALUES (${usageId}, ${tenant}, ${pkg.id}, ${item.id}, 'manual_use', ${input.reason},
      ${input.actorUserId})`);
  await settleStatus(tx, pkg.id);
  return { ok: true, usageId, itemId: item.id };
}

type OriginalUsage = {
  itemId: string;
  kind: string;
  sessions: number | null;
  grantId: string | null;
  reversed: boolean;
};

/** One ledger row of a locked package, read after its item rows are locked. */
async function lockUsage(
  tx: Tx,
  packageId: string,
  usageId: string,
): Promise<OriginalUsage | undefined> {
  if (!uuid.safeParse(usageId).success) return undefined;
  await lockItems(tx, packageId);
  const [row] = await list<OriginalUsage>(
    tx,
    sql`SELECT o.package_item_id AS "itemId", o.kind, o.sessions, o.grant_id AS "grantId",
        EXISTS (SELECT 1 FROM customer_package_usages r WHERE r.reverses_usage_id = o.id) AS reversed
      FROM customer_package_usages o WHERE o.id = ${usageId} AND o.package_id = ${packageId}`,
  );
  return row;
}

/** Allowed on a completed package, and on an overdue one the expiry job has not closed yet: it only
 * gives a session back. */
export async function reverseUsage(
  tx: Tx,
  input: { packageId: string; usageId: string; reason: string; actorUserId: string },
): Promise<LedgerResult<ReverseRefusal>> {
  const pkg = await lockPackage(tx, input.packageId);
  if (!pkg) return refuse('PACKAGE_NOT_FOUND');
  if (isClosed(pkg.status)) return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_NOT_ACTIVE);
  const original = await lockUsage(tx, pkg.id, input.usageId);
  if (!original) return refuse('USAGE_NOT_FOUND');
  if (original.kind !== 'auto' && original.kind !== 'manual_use') {
    return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_USAGE_NOT_REVERSIBLE);
  }
  if (original.reversed) {
    return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_USAGE_ALREADY_REVERSED);
  }
  const usageId = uuidv7();
  await tx.execute(sql`INSERT INTO customer_package_usages
    (id, tenant_id, package_id, package_item_id, kind, reverses_usage_id, reason, actor_user_id)
    VALUES (${usageId}, ${tenant}, ${pkg.id}, ${original.itemId}, 'manual_reversal',
      ${input.usageId}, ${input.reason}, ${input.actorUserId})`);
  await settleStatus(tx, pkg.id);
  return { ok: true, usageId, itemId: original.itemId };
}

/** Turns `sessions` of one line into balance (V10). `postGrant` writes the balance grant and returns
 * its id, or null when the value is 0. It runs once, after every check and before the ledger row; it
 * may throw to roll the caller's transaction back. */
export async function convertSessions(
  tx: Tx,
  input: {
    packageId: string;
    itemId: string;
    sessions: number;
    reason: string;
    actorUserId: string;
    postGrant: () => Promise<string | null>;
  },
): Promise<LedgerResult<ConvertRefusal>> {
  const pkg = await lockPackage(tx, input.packageId);
  if (!pkg) return refuse('PACKAGE_NOT_FOUND');
  if (isClosed(pkg.status) || pkg.expired) {
    return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_NOT_ACTIVE);
  }
  const wanted = input.itemId.toLowerCase();
  const item = (await lockItems(tx, pkg.id)).find((i) => i.id === wanted);
  if (!item) return refuse('ITEM_NOT_FOUND');
  if (item.sessionsIncluded === null) {
    return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_NOT_CONVERTIBLE);
  }
  // Sessions that appointments still need stay on the line. One statement: an appointment completing
  // meanwhile (it does not take the package lock) is seen as either open or completed, never neither.
  const reserved = (
    await list(tx, sql`(${recentPendingAutoUseSql(item.id)}) UNION (${openPinnedSql(item.id)})`)
  ).length;
  if (input.sessions > item.sessionsIncluded - item.taken - reserved) {
    return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_SESSIONS_INSUFFICIENT);
  }
  const grantId = await input.postGrant();
  const usageId = uuidv7();
  await tx.execute(sql`INSERT INTO customer_package_usages
    (id, tenant_id, package_id, package_item_id, kind, sessions, grant_id, reason, actor_user_id)
    VALUES (${usageId}, ${tenant}, ${pkg.id}, ${item.id}, 'conversion', ${input.sessions},
      ${grantId}::uuid, ${input.reason}, ${input.actorUserId})`);
  await settleStatus(tx, pkg.id);
  return { ok: true, usageId, itemId: item.id };
}

export type ReverseConversionResult =
  | { ok: true; usageId: string; itemId: string; sessions: number; grantId: string | null }
  | { ok: false; code: ReverseRefusal };

/** Gives every session of one conversion back, once. `closeGrant` voids the balance grant of the
 * conversion (skipped when it had none) and throws when the balance was spent: the database refuses
 * the reversal while the grant is open. */
export async function reverseConversion(
  tx: Tx,
  input: {
    packageId: string;
    usageId: string;
    reason: string;
    actorUserId: string;
    closeGrant: (grantId: string) => Promise<void>;
  },
): Promise<ReverseConversionResult> {
  const pkg = await lockPackage(tx, input.packageId);
  if (!pkg) return refuse('PACKAGE_NOT_FOUND');
  if (isClosed(pkg.status) || pkg.expired) {
    return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_NOT_ACTIVE);
  }
  const original = await lockUsage(tx, pkg.id, input.usageId);
  if (!original) return refuse('USAGE_NOT_FOUND');
  // The table's CHECK gives every conversion its sessions.
  if (original.kind !== 'conversion' || original.sessions === null) {
    return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_USAGE_NOT_REVERSIBLE);
  }
  if (original.reversed) {
    return refuse(CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_USAGE_ALREADY_REVERSED);
  }
  const { itemId, sessions, grantId } = original;
  if (grantId !== null) await input.closeGrant(grantId);
  const usageId = uuidv7();
  await tx.execute(sql`INSERT INTO customer_package_usages
    (id, tenant_id, package_id, package_item_id, kind, reverses_usage_id, sessions, reason,
      actor_user_id)
    VALUES (${usageId}, ${tenant}, ${pkg.id}, ${itemId}, 'conversion_reversal', ${input.usageId},
      ${sessions}, ${input.reason}, ${input.actorUserId})`);
  await settleStatus(tx, pkg.id);
  return { ok: true, usageId, itemId, sessions, grantId };
}

/** `FROM … WHERE` of the (package p, item i) pairs that can take a session of this service. The
 * arguments must not reference the aliases c, p, i or u. */
export function packageMatchSql(input: {
  customerId: SQL;
  serviceId: SQL;
  branchId: SQL;
  completedAt: SQL;
}): SQL {
  const { customerId, serviceId, branchId, completedAt } = input;
  return sql`FROM customer_packages p
    JOIN customer_package_items i ON i.tenant_id = p.tenant_id AND i.package_id = p.id
    WHERE p.tenant_id = ${tenant}
      AND p.customer_id = ANY (${customerLineage(customerId)})
      AND i.service_id = ${serviceId}
      AND p.status = 'active'
      AND p.created_at <= ${completedAt}
      AND (p.branch_id IS NULL OR p.branch_id = ${branchId})
      AND (p.expires_on IS NULL OR p.expires_on >= ${vnDate(completedAt)})
      AND ${hasSessionSql}`;
}

export type AutoUsageResult =
  | { status: 'skipped' | 'already' | 'no_match' }
  | {
      status: 'used';
      usageId: string;
      packageId: string;
      itemId: string;
      customerId: string;
      completed: boolean;
    };

/** Takes one session for a completed appointment, once (unique per appointment): the line chosen at
 * the counter first, then the package that expires first, then the oldest. Safe to replay. */
export async function applyAutoUsage(tx: Tx, appointmentId: string): Promise<AutoUsageResult> {
  if (!uuid.safeParse(appointmentId).success) return { status: 'skipped' };
  const [appointment] = await list<{
    status: string;
    serviceId: string;
    branchId: string;
    customerId: string;
    chosenItemId: string | null;
  }>(
    tx,
    sql`SELECT a.status, a.service_id AS "serviceId", a.branch_id AS "branchId",
        coalesce(c.merged_into_id, c.id) AS "customerId",
        a.customer_package_item_id AS "chosenItemId"
      FROM appointments a
      JOIN customers c ON c.tenant_id = a.tenant_id AND c.id = a.customer_id
      WHERE a.id = ${appointmentId}`,
  );
  if (appointment?.status !== 'completed') return { status: 'skipped' };

  const alreadyUsed = async () =>
    (
      await list(
        tx,
        sql`SELECT 1 AS one FROM customer_package_usages
          WHERE appointment_id = ${appointmentId} AND kind = 'auto'`,
      )
    ).length > 0;
  if (await alreadyUsed()) return { status: 'already' };

  const match = packageMatchSql({
    customerId: sql`${appointment.customerId}::uuid`,
    serviceId: sql`${appointment.serviceId}::uuid`,
    branchId: sql`${appointment.branchId}::uuid`,
    // Stays in SQL: a JS Date would drop the microseconds.
    completedAt: sql`(SELECT min(h.created_at) FROM appointment_status_history h
      WHERE h.appointment_id = ${appointmentId} AND h.to_status = 'completed')`,
  });
  const candidates = await list<{ packageId: string }>(
    tx,
    sql`SELECT p.id AS "packageId" ${match}
      ORDER BY coalesce(i.id = ${appointment.chosenItemId}::uuid, false) DESC,
        p.expires_on ASC NULLS LAST, p.created_at, i.created_at, p.id, i.id`,
  );
  for (const { packageId } of candidates) {
    if (!(await lockPackage(tx, packageId))) continue;
    await lockItems(tx, packageId);
    if (await alreadyUsed()) return { status: 'already' };
    // Matched again under the locks: the last session may be gone.
    const [item] = await list<{ itemId: string }>(
      tx,
      sql`SELECT i.id AS "itemId" ${match} AND p.id = ${packageId}
        ORDER BY i.created_at, i.id LIMIT 1`,
    );
    if (!item) continue;
    const [inserted] = await list<{ id: string }>(
      tx,
      sql`INSERT INTO customer_package_usages
        (id, tenant_id, package_id, package_item_id, kind, appointment_id)
        VALUES (${uuidv7()}, ${tenant}, ${packageId}, ${item.itemId}, 'auto', ${appointmentId})
        ON CONFLICT (tenant_id, appointment_id) WHERE kind = 'auto' DO NOTHING
        RETURNING id`,
    );
    if (!inserted) return { status: 'already' };
    const settled = await settleStatus(tx, packageId);
    return {
      status: 'used',
      usageId: inserted.id,
      packageId,
      itemId: item.itemId,
      customerId: appointment.customerId,
      completed: settled === 'completed',
    };
  }
  // A concurrent run of the same completion may have taken the last session before the search.
  return { status: (await alreadyUsed()) ? 'already' : 'no_match' };
}

/** Completed appointments without an automatic use that a (package p, item i) pair narrowed by
 * `onlyPair` can serve. Returns a SELECT of `appointmentId`, with appointments as `a`, its
 * completion as `done.at`; more `AND` conditions on those can follow. */
function owedAutoUseSql(onlyPair: SQL): SQL {
  const match = packageMatchSql({
    customerId: sql`coalesce(cu.merged_into_id, cu.id)`,
    serviceId: sql`a.service_id`,
    branchId: sql`a.branch_id`,
    completedAt: sql`done.at`,
  });
  return sql`SELECT a.id::text AS "appointmentId"
    FROM appointments a
    JOIN customers cu ON cu.tenant_id = a.tenant_id AND cu.id = a.customer_id
    CROSS JOIN LATERAL (SELECT min(h.created_at) AS at FROM appointment_status_history h
      WHERE h.appointment_id = a.id AND h.to_status = 'completed') done
    WHERE a.status = 'completed'
      AND NOT EXISTS (SELECT 1 FROM customer_package_usages x
        WHERE x.appointment_id = a.id AND x.kind = 'auto')
      AND EXISTS (SELECT 1 ${match} ${onlyPair})`;
}

/** Completed appointments that still owe their automatic use to a package overdue on `today`
 * (of `packageId` only, when given). Any age, unlike the 48 h catch-up: the expiry waits for them.
 * Same shape as `owedAutoUseSql`. */
export function pendingAutoUseSql(today: string, packageId?: string): SQL {
  const only = packageId === undefined ? sql`` : sql`AND p.id = ${packageId}`;
  return owedAutoUseSql(sql`AND p.expires_on < ${today}::date ${only}`);
}

/** Completed appointments the catch-up can still charge to this line. */
const recentPendingAutoUseSql = (itemId: string) =>
  sql`${owedAutoUseSql(sql`AND i.id = ${itemId}`)}
    AND done.at >= ${new Date(Date.now() - RECONCILE_WINDOW_MS)}`;

const OPEN_STATUSES = APPOINTMENT_STATUSES.filter((status) => !isTerminalStatus(status));

/** Appointments that chose this line (walk-ins), can still complete and have not used a session. */
const openPinnedSql = (itemId: string) => sql`SELECT a.id::text AS "appointmentId"
  FROM appointments a
  WHERE a.tenant_id = ${tenant} AND a.customer_package_item_id = ${itemId}
    AND a.status IN (${sql.join(
      OPEN_STATUSES.map((status) => sql`${status}`),
      sql`, `,
    )})
    AND NOT EXISTS (SELECT 1 FROM customer_package_usages x
      WHERE x.appointment_id = a.id AND x.kind = 'auto')`;

export type ExpireResult =
  | { status: 'skipped' | 'pending' }
  | { status: 'expired'; customerId: string; itemCount: number; expiredSessions: number };

/** Closes an active package whose last day is before `today` (a Vietnam day): one 'expiry' row per
 * line with what it forfeits, then status 'expired' (final). 'pending' and 'skipped' write nothing.
 * Safe to replay; audit entries are the caller's, in the same transaction. */
export async function expirePackage(
  tx: Tx,
  packageId: string,
  today: string,
): Promise<ExpireResult> {
  if (!uuid.safeParse(packageId).success) return { status: 'skipped' };
  const [pkg] = await list<{ id: string; customerId: string }>(
    tx,
    sql`SELECT id, customer_id AS "customerId" FROM customer_packages
      WHERE id = ${packageId} AND status = 'active' AND expires_on < ${today}::date FOR UPDATE`,
  );
  if (!pkg) return { status: 'skipped' };
  const items = await lockItems(tx, pkg.id);
  if ((await list(tx, pendingAutoUseSql(today, pkg.id))).length > 0) return { status: 'pending' };

  let expiredSessions = 0;
  for (const item of items) {
    const sessions = item.sessionsIncluded === null ? 0 : item.sessionsIncluded - item.taken;
    await tx.execute(sql`INSERT INTO customer_package_usages
      (id, tenant_id, package_id, package_item_id, kind, sessions)
      VALUES (${uuidv7()}, ${tenant}, ${pkg.id}, ${item.id}, 'expiry', ${sessions})
      ON CONFLICT (tenant_id, package_item_id) WHERE kind = 'expiry' DO NOTHING`);
    expiredSessions += sessions;
  }
  // After the rows: the database takes an expiry row only while the package is active.
  await tx.execute(sql`UPDATE customer_packages
    SET status = 'expired', version = version + 1, updated_at = now() WHERE id = ${pkg.id}`);
  return {
    status: 'expired',
    customerId: pkg.customerId,
    itemCount: items.length,
    expiredSessions,
  };
}
