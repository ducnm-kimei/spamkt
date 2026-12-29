import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { and, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AppException } from '../../platform/errors/problem.filter.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { branchCovered, effectiveOf, isUuid } from './booking-access.js';
import { loadAffected } from './appointment-affected.repository.js';
import {
  appointmentAvailabilityQuerySchema,
  appointmentQuerySchema,
  maskAppointment,
} from './appointment-dto.js';
import { appointmentScopeWhere } from './appointment-scope.js';
import * as repo from './appointment.repository.js';
import { customerAccessOf } from '../customer/customer-scope.js';
import { customerLineage } from '../customer/customer-merge.repository.js';
import { findTimelineCustomer } from '../customer/timeline/timeline.service.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AvailabilityService } from './availability.service.js';
import { allowedActionsOf } from './appointment-actions.js';
import { listReminders } from './appointment-reminder.repository.js';
import {
  resolveTransitionAccess,
  TRANSITION_POLICY,
  type TransitionRoute,
} from './appointment-transition-policy.js';

type Actor = { tenantId: string; userId: string };
const denied = () => new AppException(403, 'PERMISSION_DENIED');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
@Injectable()
export class AppointmentsService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(AvailabilityService) private readonly availabilityService: AvailabilityService,
  ) {}
  private async access(tx: Tx, actor: Actor) {
    const effective = await effectiveOf(tx, actor.userId);
    const scope = shared.scopeOf(effective, 'appointment.view');
    if (!scope) throw denied();
    const customer = shared.scopeOf(effective, 'customer.view')
      ? customerAccessOf(effective, actor.userId)
      : undefined;
    return {
      effective,
      scope,
      where: appointmentScopeWhere({ userId: actor.userId, scope }),
      customer,
    };
  }
  async auditPhones(
    tx: Tx,
    actor: Actor,
    rows: readonly {
      id: string;
      customerId: string;
      contactPhoneE164: string | null;
      contactName: string | null;
      customerNote: string | null;
      internalNote: string | null;
      phoneFull: boolean;
      customerName: string | null;
      customerNickname: string | null;
    }[],
    context?: AuditContext,
  ) {
    const audited = new Set<string>();
    for (const row of rows)
      if (
        row.phoneFull &&
        (row.contactPhoneE164 !== null ||
          [
            // Only the name on screen: an alias replaces the full name (customerListName).
            row.customerNickname?.trim() ? row.customerNickname : row.customerName,
            row.contactName,
            row.customerNote,
            row.internalNote,
          ].some((value) => value !== null && shared.maskPhonesInText(value) !== value)) &&
        !audited.has(row.customerId)
      ) {
        audited.add(row.customerId);
        await this.audit.record(tx, {
          action: 'customer.phone_viewed',
          actor: { kind: 'user', id: actor.userId },
          objectId: row.customerId,
          ...(context === undefined ? {} : { context }),
        });
      }
  }
  async list(actor: Actor, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.access(tx, actor);
      const parsed = appointmentQuerySchema.safeParse(raw ?? {});
      if (!parsed.success) throw new AppException(422, 'BAD_REQUEST');
      const query = parsed.data;
      const now = new Date();
      const from =
        query.from ??
        (query.tab === 'pending'
          ? undefined
          : query.to
            ? new Date(query.to.getTime() - 7 * 86400000)
            : now);
      const to =
        query.to ??
        (query.tab === 'pending' ? undefined : new Date((from ?? now).getTime() + 7 * 86400000));
      if (from !== undefined && to !== undefined && from >= to)
        throw new AppException(422, 'BAD_REQUEST');
      if (from !== undefined && to !== undefined && to.getTime() - from.getTime() > 7 * 86400000)
        throw new AppException(422, 'RANGE_TOO_LARGE');
      const approveScope = shared.scopeOf(access.effective, 'appointment.approve');
      if (query.tab === 'pending' && !approveScope) throw denied();
      const appointmentScope =
        query.tab === 'pending' && approveScope
          ? and(access.where, appointmentScopeWhere({ userId: actor.userId, scope: approveScope }))!
          : access.where;
      const rows = await repo.listAppointments(tx, {
        scopeWhere: appointmentScope,
        customerAccess: access.customer,
        // S28-06: past-due requests leave the pending tab; the calendar keeps them.
        from:
          query.tab === 'pending'
            ? new Date(Math.max(from?.getTime() ?? 0, shared.pastDueCutoffMs(now.getTime())))
            : from,
        to,
        branchId: query.branchId,
        performerUserId: query.performerUserId,
        statuses:
          query.tab === 'pending'
            ? ['pending']
            : query.status
              ? Array.isArray(query.status)
                ? query.status
                : [query.status]
              : undefined,
        limit: 501,
      });
      const returned = rows.slice(0, 500);
      await this.auditPhones(tx, actor, returned, context);
      return { items: returned.map(maskAppointment), truncated: rows.length > 500 };
    });
  }
  async pendingCount(actor: Actor) {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.access(tx, actor);
      const approve = shared.scopeOf(access.effective, 'appointment.approve');
      if (!approve) throw denied();
      return {
        count: await repo.countPending(
          tx,
          and(access.where, appointmentScopeWhere({ userId: actor.userId, scope: approve }))!,
          new Date(shared.pastDueCutoffMs(Date.now())),
        ),
      };
    });
  }
  async affected(actor: Actor, raw: unknown): Promise<shared.AffectedAppointmentsResponse> {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.access(tx, actor);
      const approve = shared.scopeOf(access.effective, 'appointment.approve');
      if (!approve) throw denied();
      const parsed = shared.affectedAppointmentsQuerySchema.safeParse(raw ?? {});
      if (!parsed.success) throw new AppException(422, 'BAD_REQUEST');
      const { branchId, from, to } = parsed.data;
      if (branchId !== undefined) {
        if (!isUuid(branchId)) throw scopedNotFound();
        for (const scope of [access.scope, approve]) {
          // Limit the branch helper to this scope, as on the write path.
          const permissions = { 'appointment.create': scope };
          if (
            !(await branchCovered(
              tx,
              actor.userId,
              { isOwner: false, permissions },
              branchId,
              true,
            ))
          )
            throw scopedNotFound();
        }
      }
      const first =
        from ??
        (
          await tx.execute<{ today: string }>(sql`
            SELECT (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today`)
        ).rows[0]!.today;
      const last =
        to ??
        new Date(Date.parse(first) + (shared.AFFECTED_DEFAULT_DAYS - 1) * 86_400_000)
          .toISOString()
          .slice(0, 10);
      const span = Date.parse(last) - Date.parse(first);
      if (span < 0 || span > 30 * 86_400_000) throw new AppException(422, 'BAD_REQUEST');
      const fromMs = shared.localDayUtcRange(first)[0];
      let toMs: number;
      try {
        toMs = shared.localDayUtcRange(last)[1];
      } catch {
        throw new AppException(422, 'BAD_REQUEST');
      }
      const list = await loadAffected(tx, {
        scopeWhere: and(
          access.where,
          appointmentScopeWhere({ userId: actor.userId, scope: approve }),
        )!,
        ...(branchId === undefined ? {} : { branchId }),
        fromMs,
        toMs,
      });
      return {
        items: list.slice(0, shared.AFFECTED_LIMIT).map((item) => ({
          ...item,
          startsAt: new Date(item.startsAt).toISOString(),
          blockedUntil: new Date(item.blockedUntil).toISOString(),
        })),
        count: list.length,
        truncated: list.length > shared.AFFECTED_LIMIT,
      };
    });
  }
  async detail(actor: Actor, id: string, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.access(tx, actor);
      if (!uuid.test(id)) throw scopedNotFound();
      const row = await repo.getAppointment(tx, id, {
        scopeWhere: access.where,
        customerAccess: access.customer,
      });
      await this.auditPhones(tx, actor, [row], context);
      const routes = Object.keys(TRANSITION_POLICY) as TransitionRoute[];
      const coverageColumns = routes.map((route) => {
        const transitionAccess = resolveTransitionAccess(route, access.effective);
        const where = transitionAccess.scopes.length
          ? sql`(${sql.join(
              transitionAccess.scopes.map((scope) =>
                appointmentScopeWhere({ userId: actor.userId, scope }),
              ),
              sql` OR `,
            )})`
          : sql`false`;
        return sql`EXISTS (SELECT 1 FROM appointments a WHERE a.id=${row.id}::uuid
          AND EXISTS (SELECT 1 FROM branches b WHERE b.id=a.branch_id AND b.status='active')
          AND ${where}) AS ${sql.identifier(route)}`;
      });
      const actionScopes = (
        await tx.execute<Record<TransitionRoute, boolean> & { branchActive: boolean }>(
          sql`SELECT EXISTS (SELECT 1 FROM branches b WHERE b.id=${row.branchId}::uuid
            AND b.status='active') AS "branchActive", ${sql.join(coverageColumns, sql`, `)}`,
        )
      ).rows[0]!;
      const approveScope = shared.scopeOf(access.effective, 'appointment.approve');
      const editCovered = approveScope
        ? await branchCovered(
            tx,
            actor.userId,
            { isOwner: false, permissions: { 'appointment.create': approveScope } },
            row.branchId,
            true,
          )
        : false;
      return {
        ...maskAppointment(row),
        allowedActions: allowedActionsOf(
          {
            ...row,
            performerUserId: actionScopes.branchActive ? row.performerUserId : null,
          },
          access.effective,
          actor.userId,
          (action) => (action === 'edit' ? editCovered : actionScopes[action]),
          Date.now(),
        ),
        history: (await repo.listHistory(tx, id)).map((item) => ({
          ...item,
          createdAt: new Date(item.createdAt).toISOString(),
        })),
        reminders: await listReminders(tx, row.id, row.startsAt),
      };
    });
  }

  availability(actor: Actor, raw: unknown) {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await effectiveOf(tx, actor.userId);
      const scopes = (['appointment.create', 'appointment.approve'] as const).flatMap((key) => {
        const scope = shared.scopeOf(effective, key);
        return scope ? [scope] : [];
      });
      if (!scopes.length) throw denied();
      const parsed = appointmentAvailabilityQuerySchema.safeParse(raw ?? {});
      if (!parsed.success) throw new AppException(422, 'BAD_REQUEST');
      if (parsed.data.excludeAppointmentId !== undefined) {
        const viewScope = shared.scopeOf(effective, 'appointment.view');
        if (!viewScope) throw scopedNotFound();
        const inViewScope = await tx.execute(
          sql`SELECT 1 FROM appointments a WHERE a.id=${parsed.data.excludeAppointmentId}::uuid
            AND ${appointmentScopeWhere({ userId: actor.userId, scope: viewScope })}
            LIMIT 1`,
        );
        if (!inViewScope.rows.length) throw scopedNotFound();
      }
      const covered = await Promise.all(
        scopes.map((scope) =>
          branchCovered(
            tx,
            actor.userId,
            { isOwner: false, permissions: { 'appointment.create': scope } },
            parsed.data.branchId,
            true,
          ),
        ),
      );
      if (!covered.some(Boolean)) throw scopedNotFound();
      const params = {
        branchId: parsed.data.branchId,
        serviceId: parsed.data.serviceId,
        date: parsed.data.date,
        ...(parsed.data.performerUserId === undefined
          ? {}
          : { preferredPerformerId: parsed.data.performerUserId }),
        ...(parsed.data.excludeAppointmentId === undefined
          ? {}
          : { excludeAppointmentId: parsed.data.excludeAppointmentId }),
      };
      const slots = await this.availabilityService.getAvailableSlots(tx, params);
      return this.availabilityService.getStaffAvailability(
        tx,
        params,
        slots,
        parsed.data.includeNow === 'true',
      );
    });
  }

  async listForCustomer(actor: Actor, customerId: string, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.access(tx, actor);
      const customer = customerAccessOf(access.effective, actor.userId);
      const kept = await findTimelineCustomer(tx, customer, customerId);
      const parsed = z
        .strictObject({
          limit: z.coerce.number().int().min(1).max(50).default(20),
          cursor: z.string().min(1).max(200).optional(),
        })
        .safeParse(raw ?? {});
      if (!parsed.success) throw new AppException(422, 'BAD_REQUEST');
      let cursor: { startsAt: string; id: string } | undefined;
      if (parsed.data.cursor !== undefined) {
        const decoded = Buffer.from(parsed.data.cursor, 'base64url').toString();
        const parts = decoded.split('|');
        if (
          parts.length !== 2 ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(parts[0]!) ||
          Number.isNaN(Date.parse(parts[0]!)) ||
          !uuid.test(parts[1]!)
        )
          throw new AppException(422, 'BAD_REQUEST');
        cursor = { startsAt: parts[0]!, id: parts[1]! };
      }
      const rows = await repo.listAppointments(tx, {
        scopeWhere: access.where,
        customerAccess: customer,
        customerIds: sql`a.customer_id = ANY(${customerLineage(sql`${kept}::uuid`)})`,
        cursor,
        newestFirst: true,
        limit: parsed.data.limit + 1,
      });
      const items = rows.slice(0, parsed.data.limit);
      await this.auditPhones(tx, actor, items, context);
      const last = items.at(-1);
      return {
        items: items.map(maskAppointment),
        nextCursor:
          rows.length > items.length && last
            ? Buffer.from(`${last.cursorAt}|${last.id}`).toString('base64url')
            : null,
      };
    });
  }
}
