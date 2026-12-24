import { ApiProperty } from '@nestjs/swagger';
import {
  APPOINTMENT_SOURCES,
  type AppointmentItem,
  type AppointmentSource,
  type EffectivePermissions,
  scopeOf,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { appointmentScopeWhere } from '../../booking/appointment-scope.js';
import { cutOf } from '../../chat/content-mask.js';
import { itemAt, type TimelineSource } from './timeline-source.js';

type Row = {
  id: string;
  at: string;
  serviceName: string;
  status: string;
  source: AppointmentSource;
};

export const appointmentSource: TimelineSource = {
  kind: 'appointment',
  visible: (effective: EffectivePermissions) =>
    scopeOf(effective, 'appointment.view') !== undefined,
  async fetch(ctx) {
    const scope = scopeOf(ctx.effective, 'appointment.view');
    if (!scope) return [];
    const { rows } = await ctx.tx.execute<Row>(sql`SELECT a.id::text AS "id",
        to_char(a.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at",
        s.name AS "serviceName", a.status, a.source
      FROM appointments a JOIN services s ON s.tenant_id = a.tenant_id AND s.id = a.service_id
      WHERE a.customer_id = ANY(${ctx.lineage})
        AND ${appointmentScopeWhere({ userId: ctx.userId, scope })}
        AND ${ctx.olderThan(sql`a.starts_at`, sql`a.id::text`)}
      ORDER BY a.starts_at DESC, a.id::text COLLATE "C" DESC LIMIT ${ctx.limit}`);
    return rows.map((r) => ({
      at: r.at,
      kind: 'appointment' as const,
      id: r.id,
      item: {
        kind: 'appointment' as const,
        id: r.id,
        at: itemAt(r.at),
        serviceName: cutOf(200)(r.serviceName, false)!,
        status: r.status,
        source: r.source,
      },
    }));
  },
};

export class AppointmentTimelineItemDto implements AppointmentItem {
  @ApiProperty({ enum: ['appointment'] }) kind!: 'appointment';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ maxLength: 200 }) serviceName!: string;
  @ApiProperty({ minLength: 1, maxLength: 40 }) status!: string;
  @ApiProperty({ enum: APPOINTMENT_SOURCES }) source!: AppointmentSource;
}
