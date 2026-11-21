import { Inject, Injectable } from '@nestjs/common';
import { scopeOf } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { withTenant } from '../../platform/db/index.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { appointmentScopeWhere } from './appointment-scope.js';
import { fail } from './appointment-write.repository.js';
import { effectiveOf, isUuid } from './booking-access.js';

type Actor = { tenantId: string; userId: string };

@Injectable()
export class AppointmentAckService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  ack(actor: Actor, id: string, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await effectiveOf(tx, actor.userId);
      const scope = scopeOf(effective, 'appointment.view');
      if (!scope) throw fail(403, 'PERMISSION_DENIED');
      if (!isUuid(id)) throw scopedNotFound();
      const row = (
        await tx.execute<{ id: string; status: string; ackAt: Date | string | null }>(
          sql`SELECT id::text,status,performer_ack_at AS "ackAt" FROM appointments a
            WHERE a.id=${id}::uuid AND ${appointmentScopeWhere({ userId: actor.userId, scope })}
              AND a.performer_user_id=${actor.userId}::uuid
              AND EXISTS (SELECT 1 FROM branches b WHERE b.id=a.branch_id AND b.status='active')
            FOR UPDATE`,
        )
      ).rows[0];
      if (!row) throw scopedNotFound();
      if (row.ackAt) return { id: row.id, performerAckAt: new Date(row.ackAt).toISOString() };
      if (row.status !== 'confirmed') throw fail(409, 'INVALID_STATE');
      const updated = (
        await tx.execute<{ ackAt: Date | string }>(
          sql`UPDATE appointments SET performer_ack_at=clock_timestamp(),
            performer_ack_by=${actor.userId}::uuid,updated_at=clock_timestamp()
            WHERE id=${id}::uuid AND performer_ack_at IS NULL
            RETURNING performer_ack_at AS "ackAt"`,
        )
      ).rows[0]!;
      await this.audit.record(tx, {
        action: 'appointment.acknowledged',
        actor: { kind: 'user', id: actor.userId },
        objectId: row.id,
        ...(context ? { context } : {}),
      });
      return { id: row.id, performerAckAt: new Date(updated.ackAt).toISOString() };
    });
  }
}
