import { and, asc, desc, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Tx } from '../../platform/db/index.js';
import {
  APPOINTMENT_STATUSES,
  appointments,
  appointmentStatusHistory,
  customers,
  services,
  users,
} from '../../db/schema/index.js';
import { type CustomerAccess, customerInBranches } from '../customer/customer-scope.js';
import type { Scope } from '@spamkt/shared';
import { scopedNotFound } from '../rbac/scope-sql.js';

const appointmentAlias = alias(appointments, 'a');
const effectiveCustomerId = () =>
  sql<string>`COALESCE((SELECT merged.merged_into_id FROM customers merged WHERE merged.tenant_id = a.tenant_id AND merged.id = a.customer_id), a.customer_id)`;
const customerVisible = (access: CustomerAccess, scope: Scope): SQL<boolean> => {
  if (scope.all) return sql<boolean>`true`;
  const parts: SQL<boolean>[] = [];
  if (scope.branchIds.length)
    parts.push(
      // ADR 0003 M6: branch membership of the effective (kept) customer, not its primary branch.
      customerInBranches(effectiveCustomerId(), scope.branchIds) as SQL<boolean>,
    );
  if (scope.assigned)
    parts.push(
      sql<boolean>`EXISTS (SELECT 1 FROM customer_assignees ca WHERE ca.tenant_id = a.tenant_id AND ca.customer_id = ${effectiveCustomerId()} AND ca.user_id = ${access.userId}::uuid)`,
    );
  return parts.length ? sql<boolean>`(${sql.join(parts, sql` OR `)})` : sql<boolean>`false`;
};
/** A column of the effective (kept) customer, never of a merged-away source. */
const keptColumn = (column: 'nickname' | 'customer_code') =>
  sql`(SELECT k.${sql.identifier(column)} FROM customers k WHERE k.tenant_id = a.tenant_id AND k.id = ${effectiveCustomerId()})`;
const projection = (a: typeof appointmentAlias, access: CustomerAccess | undefined) => ({
  id: a.id,
  branchId: a.branchId,
  serviceId: a.serviceId,
  performerUserId: a.performerUserId,
  resourceId: a.resourceId,
  cursorAt: sql<string>`to_char(a.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  customerId: effectiveCustomerId(),
  startsAt: a.startsAt,
  endsAt: a.endsAt,
  blockedUntil: a.blockedUntil,
  version: a.version,
  status: a.status,
  source: a.source,
  contactName: a.contactName,
  contactPhoneE164: a.contactPhoneE164,
  customerNote: a.customerNote,
  internalNote: a.internalNote,
  customerNotNotified: a.customerNotNotified,
  // Survivor of a merge first (full name, then Zalo name), then the customer itself; the same order
  // as the push title (push-delivery.repository.ts) and the status notice (appointment-notice.ts).
  customerName: sql<
    string | null
  >`COALESCE((SELECT COALESCE(kept.full_name, kept.display_name) FROM customers kept WHERE kept.tenant_id = a.tenant_id AND kept.id = (SELECT merged.merged_into_id FROM customers merged WHERE merged.tenant_id = a.tenant_id AND merged.id = a.customer_id)), customers.full_name, customers.display_name)`,
  // S35-01: alias and code for the staff list name. The code is read only inside customer.view.
  customerNickname: sql<string | null>`${keptColumn('nickname')}`,
  customerCode:
    access === undefined
      ? sql<string | null>`NULL::text`
      : sql<
          string | null
        >`CASE WHEN ${customerVisible(access, access.view)} THEN ${keptColumn('customer_code')} END`,
  serviceName: services.name,
  performerName: users.fullName,
  canViewCustomer:
    access === undefined ? sql<boolean>`false` : customerVisible(access, access.view),
  phoneFull:
    access === undefined
      ? sql<boolean>`false`
      : sql<boolean>`(${customerVisible(access, access.view)} AND ${access.phone === undefined ? sql<boolean>`false` : customerVisible(access, access.phone)})`,
});

export type AppointmentRow = ReturnType<typeof projection>;
type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];
type ListArgs = {
  scopeWhere: SQL;
  customerAccess: CustomerAccess | undefined;
  from?: Date;
  to?: Date;
  branchId?: string;
  performerUserId?: string;
  statuses?: readonly AppointmentStatus[];
  limit: number;
  customerIds?: SQL;
  cursor?: { startsAt: string; id: string };
  newestFirst?: boolean;
};
export async function listAppointments(tx: Tx, args: ListArgs) {
  const a = appointmentAlias;
  const filters: (SQL | undefined)[] = [
    args.scopeWhere,
    args.from === undefined ? undefined : gte(a.startsAt, args.from),
    args.to === undefined ? undefined : lt(a.startsAt, args.to),
    args.branchId === undefined ? undefined : eq(a.branchId, args.branchId),
    args.performerUserId === undefined ? undefined : eq(a.performerUserId, args.performerUserId),
    args.statuses === undefined || args.statuses.length === 0
      ? undefined
      : inArray(a.status, [...args.statuses]),
    args.customerIds,
    args.cursor === undefined
      ? undefined
      : sql`(a.starts_at, a.id) < (${args.cursor.startsAt}::timestamptz, ${args.cursor.id}::uuid)`,
  ];
  return tx
    .select(projection(a, args.customerAccess))
    .from(a)
    .leftJoin(customers, and(eq(customers.tenantId, a.tenantId), eq(customers.id, a.customerId)))
    .innerJoin(services, and(eq(services.tenantId, a.tenantId), eq(services.id, a.serviceId)))
    .leftJoin(users, and(eq(users.tenantId, a.tenantId), eq(users.id, a.performerUserId)))
    .where(and(...filters))
    .orderBy(...(args.newestFirst ? [desc(a.startsAt), desc(a.id)] : [asc(a.startsAt), asc(a.id)]))
    .limit(args.limit);
}
export async function getAppointment(
  tx: Tx,
  id: string,
  args: Omit<ListArgs, 'from' | 'to' | 'branchId' | 'performerUserId' | 'statuses' | 'limit'>,
) {
  const a = appointmentAlias;
  const rows = await tx
    .select(projection(a, args.customerAccess))
    .from(a)
    .leftJoin(customers, and(eq(customers.tenantId, a.tenantId), eq(customers.id, a.customerId)))
    .innerJoin(services, and(eq(services.tenantId, a.tenantId), eq(services.id, a.serviceId)))
    .leftJoin(users, and(eq(users.tenantId, a.tenantId), eq(users.id, a.performerUserId)))
    .where(and(eq(a.id, id), args.scopeWhere))
    .limit(1);
  if (!rows[0]) throw scopedNotFound();
  return rows[0];
}
export const listHistory = (tx: Tx, appointmentId: string) =>
  tx
    .select({
      fromStatus: appointmentStatusHistory.fromStatus,
      toStatus: appointmentStatusHistory.toStatus,
      actorKind: appointmentStatusHistory.actorKind,
      actorUserId: appointmentStatusHistory.actorUserId,
      reasonCode: appointmentStatusHistory.reasonCode,
      createdAt: appointmentStatusHistory.createdAt,
    })
    .from(appointmentStatusHistory)
    .where(eq(appointmentStatusHistory.appointmentId, appointmentId))
    .orderBy(asc(appointmentStatusHistory.createdAt), asc(appointmentStatusHistory.id));
/** Pending requests starting at or after `cutoff` (S28-06: older ones are past due). */
export async function countPending(tx: Tx, scopeWhere: SQL, cutoff: Date) {
  const { rows } = await tx.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM appointments a WHERE ${scopeWhere} AND a.status='pending'
      AND a.starts_at >= ${cutoff.toISOString()}::timestamptz`,
  );
  return rows[0]?.count ?? 0;
}
