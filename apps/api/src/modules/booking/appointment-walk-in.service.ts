// S30-01c; owner decision V7; erd.md §7 decision 102; permissions.md §7.2 item 2; CLAUDE.md
// invariants 1, 2, 8. A customer at the counter: one transaction creates the confirmed appointment
// (source walk_in, start = now cut to the minute), runs the existing edges up to in_progress or
// completed and, when completed here, charges the package line the staff member chose. The customer
// is present, so nothing is sent to them. Any refusal rolls everything back.
// Lock order: idempotency key, package, its item rows, time slot, appointment. The package comes
// before the appointment, as in the ledger (deadlock 40P01 otherwise).
import { Inject, Injectable } from '@nestjs/common';
import { CUSTOMER_PACKAGE_ERROR_CODES as CODES } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { withTenant, type Tx } from '../../platform/db/index.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { billingWriteAccessOf } from '../customer/billing/customer-billing.repository.js';
import { autoUseAndAudit } from '../customer/packages/customer-package-auto-use.js';
import {
  pinPackageItem,
  type PinRefusal,
} from '../customer/packages/customer-package-pin.repository.js';
import { requirePortalPlan } from '../portal/portal-gate.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { recordOverlapOverride, resolveOverlap } from './appointment-overlap.js';
import { resolveTransitionAccess, TRANSITION_POLICY } from './appointment-transition-policy.js';
import { applyTransition, loadForTransition } from './appointment-transition.repository.js';
import { transitionScopeWhere } from './appointment-transition.service.js';
import { idempotencySchema, walkInSchema, type WalkIn } from './appointment-write-dto.js';
import * as repo from './appointment-write.repository.js';
import { assertCreateReach, covered } from './appointment-write.service.js';
import { effectiveOf, isUuid, requireAny } from './booking-access.js';

type Actor = { tenantId: string; userId: string };
type Result = ReturnType<typeof repo.resultOf>;

const PIN_REFUSALS: Record<PinRefusal, readonly [status: number, code: string]> = {
  PACKAGE_NOT_ACTIVE: [409, CODES.PACKAGE_NOT_ACTIVE],
  PACKAGE_EXHAUSTED: [409, CODES.PACKAGE_EXHAUSTED],
  BRANCH_UNAVAILABLE: [422, CODES.BRANCH_UNAVAILABLE],
  SERVICE_MISMATCH: [422, 'BAD_REQUEST'],
};

/** The appointment already saved under this key, or undefined; another request's key: 422. */
async function savedUnder(tx: Tx, userId: string, key: string, b: WalkIn) {
  const prior = (
    await tx.execute<
      repo.Row & { customerId: string; source: string; customerPackageItemId: string | null }
    >(sql`SELECT ${repo.projection},customer_id::text AS "customerId",branch_id::text AS "branchId",
        service_id::text AS "serviceId",source,customer_package_item_id::text AS "customerPackageItemId"
      FROM appointments WHERE created_by=${userId} AND idempotency_key=${key} AND booking_link_id IS NULL LIMIT 1`)
  ).rows[0];
  if (!prior) return undefined;
  const same =
    prior.source === 'walk_in' &&
    prior.customerId === b.customerId &&
    prior.branchId === b.branchId &&
    prior.serviceId === b.serviceId &&
    // Omitted allocations ask the server to choose; replay keeps its saved choice.
    (b.performerUserId === undefined || prior.performerUserId === b.performerUserId) &&
    (b.resourceId === undefined || prior.resourceId === b.resourceId) &&
    prior.customerPackageItemId === (b.customerPackageItemId ?? null) &&
    (b.finish === 'start' || prior.status === 'completed');
  if (!same) throw repo.fail(422, 'IDEMPOTENCY_KEY_REUSED');
  return prior;
}

@Injectable()
export class AppointmentWalkInService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  create(actor: Actor, raw: unknown, rawKey: unknown, context?: AuditContext): Promise<Result> {
    return withTenant(actor.tenantId, (tx) => this.createInTx(tx, actor, raw, rawKey, context));
  }

  /** S30-02a: the customer comes from the path; a body that names one is refused. */
  async createForCustomer(
    actor: Actor,
    customerId: string,
    body: unknown,
    rawKey: unknown,
    context?: AuditContext,
  ): Promise<Result> {
    if (!isUuid(customerId)) throw scopedNotFound();
    if (
      typeof body !== 'object' ||
      body === null ||
      Array.isArray(body) ||
      Object.hasOwn(body, 'customerId')
    )
      throw repo.fail(422, 'BAD_REQUEST');
    return this.create(actor, { ...body, customerId }, rawKey, context);
  }

  /** For a caller that already holds a withTenant transaction of the actor's tenant. */
  async createInTx(
    tx: Tx,
    actor: Actor,
    raw: unknown,
    rawKey: unknown,
    context?: AuditContext,
  ): Promise<Result> {
    const p = await effectiveOf(tx, actor.userId);
    requireAny(p, ['appointment.create']);
    const parsed = walkInSchema.safeParse(raw);
    const parsedKey = idempotencySchema.safeParse(rawKey);
    if (!parsed.success || !parsedKey.success) throw repo.fail(422, 'BAD_REQUEST');
    const [b, key] = [parsed.data, parsedKey.data];
    await assertCreateReach(tx, actor, p, b);
    if (!(await covered(tx, actor, p, 'appointment.approve', b.branchId)))
      throw repo.fail(403, 'PERMISSION_DENIED');
    const itemId = b.customerPackageItemId ?? null;
    const access =
      itemId === null ? undefined : billingWriteAccessOf(p, actor.userId, 'customer.package');
    if (access) await requirePortalPlan(tx);

    // The same lock as AppointmentWriteService.create: both share the key space.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId + ':' + actor.userId + ':' + key},0))`,
    );
    const prior = await savedUnder(tx, actor.userId, key, b);
    if (prior) return repo.resultOf(prior);
    const overlap = await resolveOverlap(tx, b);

    if (access && itemId !== null) {
      const pinned = await pinPackageItem(tx, access, {
        customerId: b.customerId,
        itemId,
        serviceId: b.serviceId,
        branchId: b.branchId,
      });
      if (!pinned.ok) throw repo.fail(...PIN_REFUSALS[pinned.code]);
    }

    const appointment = {
      customerId: b.customerId,
      branchId: b.branchId,
      serviceId: b.serviceId,
      performerUserId: b.performerUserId,
      resourceId: b.resourceId,
      internalNote: b.internalNote,
      startsAt: (await this.startsAt(tx)).toISOString(),
      status: 'confirmed' as const,
    };
    // A taken performer or room is 409 SLOT_TAKEN unless the tenant allows the asked override.
    const frame = await repo.frameFor(tx, appointment, true, undefined, undefined, overlap, true);
    const row = await repo.insertAppointment(tx, actor.userId, key, appointment, frame, {
      customerPackageItemId: itemId,
    });
    await this.audit.record(tx, {
      action: 'appointment.walk_in_created',
      actor: { kind: 'user', id: actor.userId },
      objectId: row.id,
      after: { finish: b.finish, ...(itemId ? { customerPackageItemId: itemId } : {}) },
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
    await repo.emitCreated(tx, row, { notifyCustomer: false });

    let saved = row;
    const routes = ['check-in', 'start', ...(b.finish === 'complete' ? ['complete'] : [])] as (
      'check-in' | 'start' | 'complete'
    )[];
    for (const route of routes) {
      const scope = transitionScopeWhere(actor.userId, resolveTransitionAccess(route, p));
      const current = await loadForTransition(tx, row.id, scope);
      if (!current) throw scopedNotFound();
      saved = await applyTransition(tx, this.audit, {
        row: current,
        to: TRANSITION_POLICY[route].to,
        version: current.version,
        actor: { kind: 'user', id: actor.userId },
        notifyCustomer: false,
        ...(context ? { context } : {}),
      });
    }
    // Without a chosen line the appointment.completed event charges by the usual rule.
    if (b.finish === 'complete' && itemId !== null) {
      const used = await autoUseAndAudit(tx, row.id);
      if (used.status !== 'used' || used.itemId !== itemId)
        throw repo.fail(409, CODES.PACKAGE_NOT_ACTIVE);
    }
    return repo.resultOf(saved);
  }

  /** The database clock, cut to the minute. Overridden by tests only. */
  protected async startsAt(tx: Tx): Promise<Date> {
    const { rows } = await tx.execute<{ at: Date | string }>(
      sql`SELECT date_trunc('minute', clock_timestamp()) AS at`,
    );
    return new Date(rows[0]!.at);
  }
}
