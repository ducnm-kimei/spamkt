// S8-09: narrow booking lookup for inventory, using performer-based consumption scope.
import { Injectable } from '@nestjs/common';
import type { AppointmentStatus, Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { appointmentScopeWhere } from './appointment-scope.js';
import { isUuid } from './booking-access.js';

type AppointmentInScope = {
  id: string;
  branchId: string;
  serviceId: string;
  status: AppointmentStatus;
};

@Injectable()
export class AppointmentLookupService {
  async findInScope(
    tx: Tx,
    { id, userId, scope }: { id: string; userId: string; scope: Scope },
  ): Promise<AppointmentInScope | undefined> {
    if (!isUuid(id)) return undefined;
    // Booking's assigned scope means customer assignment; consumption means the performer.
    const performerScope = { ...scope, assigned: false, own: scope.assigned || scope.own };
    const { rows } = await tx.execute<AppointmentInScope>(sql`
      SELECT a.id::text AS id, a.branch_id::text AS "branchId",
        a.service_id::text AS "serviceId", a.status
      FROM appointments a WHERE a.id = ${id}::uuid
        AND ${appointmentScopeWhere({ userId, scope: performerScope })}`);
    return rows[0];
  }
}
