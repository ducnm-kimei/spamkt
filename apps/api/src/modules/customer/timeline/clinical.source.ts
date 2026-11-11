// S3-13d; US-CUS-07 (skin/health on the timeline: title only, no content, no view logged);
// CLAUDE.md invariant 7; brainstorm §3.8, §6.4. Clinical notes, photos and the clinical profile
// of the lineage, read in the core's transaction (spa_app, RLS), shown only when
// customer.clinical.view covers the kept customer. Only ids and instants are selected: no
// ciphertext, file location, note or photo kind, author or editor; nothing is opened, no consent
// is checked (there is no content to guard) and the view is not audited here (the clinical tab
// logs its own view). Every item carries the one fixed title.
import { ApiProperty } from '@nestjs/swagger';
import { type ClinicalItem, type EffectivePermissions, scopeOf } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { scopePredicate, verifiedScope } from '../../rbac/scope-sql.js';
import { CUSTOMER_RESOURCE } from '../customer-scope.js';
import { itemAt, type TimelineSource } from './timeline-source.js';

const PERMISSION = 'customer.clinical.view';
const TITLE = 'clinical_record_updated';
type Row = { id: string; at: string };

export const clinicalSource: TimelineSource = {
  kind: 'clinical',
  visible: (effective: EffectivePermissions) => scopeOf(effective, PERMISSION) !== undefined,
  async fetch(ctx) {
    const granted = scopeOf(ctx.effective, PERMISSION);
    if (granted === undefined) return [];
    const scope = verifiedScope(granted);
    // The customers table keeps its name: CUSTOMER_RESOURCE names its columns.
    const { rows: covered } = await ctx.tx.execute<{ ok: boolean }>(sql`SELECT EXISTS (
        SELECT 1 FROM customers WHERE customers.id = ${ctx.keptId}::uuid
          AND ${scopePredicate(CUSTOMER_RESOURCE, { userId: ctx.userId, scope })}) AS "ok"`);
    if (covered[0]?.ok !== true) return [];
    const { rows } = await ctx.tx.execute<Row>(sql`SELECT x.id AS "id",
        to_char(x.ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at"
      FROM (
        SELECT n.id::text AS id, n.created_at AS ts FROM customer_clinical_notes n
          WHERE n.customer_id = ANY(${ctx.lineage})
        UNION ALL
        SELECT p.id::text, p.created_at FROM customer_clinical_photos p
          WHERE p.customer_id = ANY(${ctx.lineage})
        UNION ALL
        SELECT f.id::text, f.updated_at FROM customer_clinical_profiles f
          WHERE f.customer_id = ANY(${ctx.lineage})
      ) x
      WHERE ${ctx.olderThan(sql`x.ts`, sql`x.id`)}
      ORDER BY x.ts DESC, x.id COLLATE "C" DESC LIMIT ${ctx.limit}`);
    return rows.map((r) => ({
      at: r.at,
      kind: 'clinical' as const,
      id: r.id,
      item: { kind: 'clinical' as const, id: r.id, at: itemAt(r.at), title: TITLE },
    }));
  },
};

export class ClinicalTimelineItemDto implements ClinicalItem {
  @ApiProperty({ enum: ['clinical'] }) kind!: 'clinical';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({
    enum: [TITLE],
    description: 'A skin/health record changed: title only, never its content.',
  })
  title!: 'clinical_record_updated';
}
