import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf } from './booking-access.js';
import { appointmentQuerySchema, maskAppointment } from './appointment-dto.js';
import { appointmentScopeWhere } from './appointment-scope.js';
import * as repo from './appointment.repository.js';
import { customerAccessOf } from '../customer/customer-scope.js';
import { scopedNotFound } from '../rbac/scope-sql.js';

type Actor = { tenantId: string; userId: string };
const denied = () => new AppException(403, 'PERMISSION_DENIED');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
@Injectable()
export class AppointmentsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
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
  private async auditPhones(
    tx: Tx,
    actor: Actor,
    rows: readonly {
      id: string;
      customerId: string;
      contactPhoneE164: string | null;
      phoneFull: boolean;
    }[],
  ) {
    const audited = new Set<string>();
    for (const row of rows)
      if (
        row.phoneFull &&
        row.contactPhoneE164 &&
        shared.maskPhone(row.contactPhoneE164) !== row.contactPhoneE164 &&
        !audited.has(row.customerId)
      ) {
        audited.add(row.customerId);
        await this.audit.record(tx, {
          action: 'customer.phone_viewed',
          actor: { kind: 'user', id: actor.userId },
          objectId: row.customerId,
        });
      }
  }
  async list(actor: Actor, raw: unknown) {
    const parsed = appointmentQuerySchema.safeParse(raw ?? {});
    if (!parsed.success) throw new AppException(422, 'BAD_REQUEST');
    const query = parsed.data;
    if (
      query.from &&
      query.to &&
      (query.from >= query.to || query.to.getTime() - query.from.getTime() > 7 * 86400000)
    )
      throw new AppException(422, 'RANGE_TOO_LARGE');
    const result = await withTenant(actor.tenantId, async (tx) => {
      const access = await this.access(tx, actor);
      if (query.tab === 'pending' && !shared.scopeOf(access.effective, 'appointment.approve'))
        throw denied();
      const rows = await repo.listAppointments(tx, {
        scopeWhere: access.where,
        customerAccess: access.customer,
        from: query.from,
        to: query.to,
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
      await this.auditPhones(tx, actor, rows);
      return { items: rows.slice(0, 500).map(maskAppointment), truncated: rows.length > 500 };
    });
    return result;
  }
  async pendingCount(actor: Actor) {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.access(tx, actor);
      const approve = shared.scopeOf(access.effective, 'appointment.approve');
      if (!approve) throw denied();
      return {
        count: await repo.countPending(tx, access.where, {
          all: approve.all,
          branchIds: approve.branchIds,
        }),
      };
    });
  }
  async detail(actor: Actor, id: string) {
    if (!uuid.test(id)) throw scopedNotFound();
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.access(tx, actor);
      const row = await repo.getAppointment(tx, id, {
        scopeWhere: access.where,
        customerAccess: access.customer,
      });
      await this.auditPhones(tx, actor, [row]);
      return {
        ...maskAppointment(row),
        history: (await repo.listHistory(tx, id)).map((item) => ({
          ...item,
          createdAt: new Date(item.createdAt).toISOString(),
        })),
      };
    });
  }
}
