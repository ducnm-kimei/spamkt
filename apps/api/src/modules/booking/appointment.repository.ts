import { and, asc, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Tx } from '../../platform/db/index.js';
import {
  APPOINTMENT_STATUSES,
  appointments,
  appointmentStatusHistory,
  customers,
  resources,
  services,
  users,
} from '../../db/schema/index.js';
import {
  customerScopeWhere,
  phoneFullOf,
  type CustomerAccess,
} from '../customer/customer-scope.js';
import { scopedNotFound } from '../rbac/scope-sql.js';

const appointmentAlias = alias(appointments, 'a');
const projection = (a: typeof appointmentAlias, access: CustomerAccess | undefined) => ({
  id: a.id,
  customerId: a.customerId,
  startsAt: a.startsAt,
  endsAt: a.endsAt,
  status: a.status,
  contactName: a.contactName,
  contactPhoneE164: a.contactPhoneE164,
  customerNote: a.customerNote,
  internalNote: a.internalNote,
  customerName: customers.fullName,
  serviceName: services.name,
  performerName: users.fullName,
  canViewCustomer:
    access === undefined ? sql<boolean>`false` : sql<boolean>`(${customerScopeWhere(access)})`,
  phoneFull: access === undefined ? sql<boolean>`false` : sql<boolean>`(${phoneFullOf(access)})`,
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
  ];
  return tx
    .select(projection(a, args.customerAccess))
    .from(a)
    .leftJoin(customers, and(eq(customers.tenantId, a.tenantId), eq(customers.id, a.customerId)))
    .innerJoin(services, and(eq(services.tenantId, a.tenantId), eq(services.id, a.serviceId)))
    .leftJoin(users, and(eq(users.tenantId, a.tenantId), eq(users.id, a.performerUserId)))
    .leftJoin(resources, and(eq(resources.tenantId, a.tenantId), eq(resources.id, a.resourceId)))
    .where(and(...filters))
    .orderBy(asc(a.startsAt), asc(a.id))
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
    .leftJoin(resources, and(eq(resources.tenantId, a.tenantId), eq(resources.id, a.resourceId)))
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
export async function countPending(
  tx: Tx,
  scopeWhere: SQL,
  approve: { all: boolean; branchIds: readonly string[] },
) {
  const { rows } = await tx.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM appointments a WHERE ${scopeWhere} AND a.status='pending' AND (${approve.all}::boolean OR a.branch_id=ANY(${sql.param(approve.branchIds)}::uuid[]))`,
  );
  return rows[0]?.count ?? 0;
}
