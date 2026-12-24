import { Inject, Injectable } from '@nestjs/common';
import { scopeOf, type EffectivePermissions, type Permission } from '@spamkt/shared';
import { sql, and, eq } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import { z } from 'zod';
import { customers } from '../../db/schema/index.js';
import { withTenant, type Tx } from '../../platform/db/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import type { AuditContext } from '../audit/audit-entry.js';
import {
  appointmentCreateCustomerScope,
  customerAccessOf,
  customerScopeWhere,
  notMerged,
} from '../customer/customer-scope.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { effectiveOf, branchCovered, requireAny, isUuid } from './booking-access.js';
import {
  createAppointmentSchema,
  updateAppointmentSchema,
  idempotencySchema,
} from './appointment-write-dto.js';
import { recordOverlapOverride, resolveOverlap } from './appointment-overlap.js';
import * as repo from './appointment-write.repository.js';
import { enqueueAppointmentNotify } from './appointment-notify.js';
import { enqueueAppointmentReminder } from './appointment-reminder.job.js';
import { enqueueCustomerPush } from '../portal/push/customer-push.job.js';
import { skipPendingReminders } from './appointment-reminder.repository.js';
type Actor = { tenantId: string; userId: string };
function parse<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw repo.fail(422, 'BAD_REQUEST');
  return parsed.data;
}
// Restrict the existing branch helper to exactly the requested permission. No settings/view grant
// may enlarge the scope of create/approve; the helper retains assigned-role branch coverage.
export const covered = (
  tx: Tx,
  actor: Actor,
  p: EffectivePermissions,
  key: Permission,
  id: string,
) => {
  const scope = scopeOf(p, key);
  return scope
    ? branchCovered(
        tx,
        actor.userId,
        { isOwner: false, permissions: { 'appointment.create': scope } },
        id,
        true,
      )
    : Promise.resolve(false);
};
/** 404/403 unless the caller may create an appointment for this customer at this branch. */
export async function assertCreateReach(
  tx: Tx,
  actor: Actor,
  p: EffectivePermissions,
  b: { branchId: string; customerId: string },
): Promise<void> {
  if (!(await covered(tx, actor, p, 'appointment.create', b.branchId))) throw scopedNotFound();
  requireAny(p, ['customer.view']);
  const customerScope = scopeOf(p, 'customer.view');
  const createScope = scopeOf(p, 'appointment.create')!;
  if (!customerScope) throw scopedNotFound();
  const access = customerAccessOf(p, actor.userId);
  // ADR 0003 M7: appointment.create reaches customers relative to the appointment's branch.
  const createReach = appointmentCreateCustomerScope(createScope, b.branchId);
  if (createReach === undefined) throw scopedNotFound();
  const found = await tx
    .select({ id: customers.id })
    .from(customers)
    .where(
      and(
        eq(customers.id, b.customerId),
        notMerged,
        customerScopeWhere(access),
        customerScopeWhere({ ...access, view: createReach }),
      ),
    )
    .limit(1);
  if (!found.length) throw scopedNotFound();
}
@Injectable()
export class AppointmentWriteService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  async create(actor: Actor, raw: unknown, rawKey: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAny(p, ['appointment.create']);
      const b = parse(createAppointmentSchema, raw);
      const key = parse(idempotencySchema, rawKey);
      await assertCreateReach(tx, actor, p, b);
      if (
        b.status === 'confirmed' &&
        !(await covered(tx, actor, p, 'appointment.approve', b.branchId))
      )
        throw repo.fail(403, 'PERMISSION_DENIED');
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId + ':' + actor.userId + ':' + key},0))`,
      );
      const prior = (
        await tx.execute<
          repo.Row & {
            customerId: string;
            branchId: string;
            serviceId: string;
            startsAt: Date | string;
            performerUserId: string | null;
            resourceId: string | null;
            status: string;
          }
        >(
          sql`SELECT ${repo.projection},customer_id::text AS "customerId",branch_id::text AS "branchId",service_id::text AS "serviceId"
            FROM appointments WHERE created_by=${actor.userId} AND idempotency_key=${key} AND booking_link_id IS NULL LIMIT 1`,
        )
      ).rows[0];
      if (prior) {
        const same =
          prior.customerId === b.customerId &&
          prior.branchId === b.branchId &&
          prior.serviceId === b.serviceId &&
          new Date(prior.startsAt).getTime() === new Date(b.startsAt).getTime() &&
          // Omitted allocations ask the server to choose; replay keeps its saved choice.
          (b.performerUserId === undefined || prior.performerUserId === b.performerUserId) &&
          (b.resourceId === undefined || prior.resourceId === b.resourceId) &&
          prior.status === b.status;
        if (!same) throw repo.fail(422, 'IDEMPOTENCY_KEY_REUSED');
        return repo.resultOf(prior);
      }
      const overlap = await resolveOverlap(tx, b);
      const frame = await repo.frameFor(
        tx,
        b,
        b.status === 'confirmed',
        undefined,
        undefined,
        overlap,
      );
      const row = await repo.insertAppointment(tx, actor.userId, key, b, frame);
      await this.audit.record(tx, {
        action: 'appointment.created',
        actor: { kind: 'user', id: actor.userId },
        objectId: row.id,
        after: { source: 'staff' },
        ...(context ? { context } : {}),
      });
      await recordOverlapOverride(this.audit, tx, {
        route: 'create',
        userId: actor.userId,
        appointmentId: row.id,
        reasonCode: b.overrideReasonCode,
        conflictIds: frame.overlapConflictIds,
        ...(context ? { context } : {}),
      });
      await repo.emitCreated(tx, row);
      return repo.resultOf(row);
    });
  }
  async update(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAny(p, ['appointment.approve']);
      if (!isUuid(id)) throw scopedNotFound();
      const cur = (
        await tx.execute<repo.Row>(
          sql`SELECT ${repo.projection},branch_id::text AS "branchId",service_id::text AS "serviceId",internal_note AS "internalNote" FROM appointments WHERE id=${id}`,
        )
      ).rows[0];
      if (!cur || !(await covered(tx, actor, p, 'appointment.approve', cur.branchId)))
        throw scopedNotFound();
      const b = parse(updateAppointmentSchema, raw);
      if (cur.version !== b.version) throw repo.fail(409, 'VERSION_CONFLICT');
      const moving =
        b.startsAt !== undefined || b.performerUserId !== undefined || b.resourceId !== undefined;
      if (!['pending', 'confirmed'].includes(cur.status) || (moving && cur.status !== 'confirmed'))
        throw repo.fail(409, 'INVALID_STATE');
      const overlap = await resolveOverlap(tx, b);
      const next = { ...cur, ...b, startsAt: b.startsAt ?? new Date(cur.startsAt).toISOString() };
      const frame = moving
        ? await repo.frameFor(
            tx,
            {
              branchId: cur.branchId,
              serviceId: cur.serviceId,
              startsAt: next.startsAt,
              performerUserId: next.performerUserId ?? cur.performerUserId ?? undefined,
              resourceId: next.resourceId ?? cur.resourceId ?? undefined,
            },
            true,
            cur.id,
            undefined,
            overlap,
          )
        : undefined;
      const codes = [
        ...(new Date(next.startsAt).getTime() !== new Date(cur.startsAt).getTime()
          ? ['starts_at' as const]
          : []),
        ...(next.performerUserId !== cur.performerUserId ? ['performer' as const] : []),
        ...(next.resourceId !== cur.resourceId ? ['resource' as const] : []),
        ...(next.internalNote !== cur.internalNote ? ['internal_note' as const] : []),
      ];
      const clearAck = codes.includes('performer') || codes.includes('starts_at');
      const row = (
        await tx.execute<repo.Row>(
          sql`UPDATE appointments SET starts_at=${new Date(next.startsAt)},ends_at=${frame ? new Date(frame.endsAt) : new Date(cur.endsAt)},blocked_until=${frame ? new Date(frame.blockedUntil) : new Date(cur.blockedUntil)},performer_user_id=${next.performerUserId},resource_id=${next.resourceId},internal_note=${next.internalNote},performer_ack_at=${clearAck ? null : sql`performer_ack_at`},performer_ack_by=${clearAck ? null : sql`performer_ack_by`},version=version+1,updated_at=clock_timestamp() WHERE id=${cur.id} AND version=${b.version} AND status=${cur.status} RETURNING ${repo.projection}`,
        )
      ).rows[0];
      if (!row) throw repo.fail(409, 'VERSION_CONFLICT');
      if (codes.includes('starts_at')) {
        const startsAt = new Date(row.startsAt).toISOString();
        await skipPendingReminders(tx, row.id, 'rescheduled', startsAt);
        if (row.status === 'confirmed') {
          await enqueueAppointmentReminder(tx, row.id, startsAt, row.version);
          await enqueueCustomerPush(tx, row.id, 'appointment_rescheduled', String(row.version));
        }
      }
      if (
        row.performerUserId !== null &&
        row.performerUserId !== cur.performerUserId &&
        row.status === 'confirmed'
      )
        await enqueueAppointmentNotify(
          tx,
          row.id,
          'appointment_assigned',
          `${row.performerUserId}:${row.version}`,
        );
      if (codes.length) {
        // S4-11d: the update's own outbox event, same transaction as the UPDATE (invariant 8);
        // idempotent per edit, id-only payload (invariants 2, 7).
        await tx.execute(
          sql`INSERT INTO outbox_events(id,tenant_id,event_type,payload_version,payload)
            VALUES (${uuidv5(`${row.id.toLowerCase()}/updated/${row.version}`, uuidv5.URL)},current_setting('app.tenant_id')::uuid,${'appointment.updated'},1,${JSON.stringify({ appointmentId: row.id })}::jsonb) ON CONFLICT DO NOTHING`,
        );
        await this.audit.record(tx, {
          action: 'appointment.updated',
          actor: { kind: 'user', id: actor.userId },
          objectId: cur.id,
          after: { fieldCodes: codes },
          ...(context ? { context } : {}),
        });
      }
      await recordOverlapOverride(this.audit, tx, {
        route: 'update',
        userId: actor.userId,
        appointmentId: cur.id,
        reasonCode: b.overrideReasonCode,
        conflictIds: codes.some((c) => c !== 'internal_note')
          ? (frame?.overlapConflictIds ?? [])
          : [],
        ...(context ? { context } : {}),
      });
      return repo.resultOf(row);
    });
  }
}
