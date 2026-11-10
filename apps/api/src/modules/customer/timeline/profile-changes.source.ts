// S3-13b; US-CUS-07; brainstorm §2 D1, §3.4; invariants 1, 2, 7, 8. Tier, stage and tag changes
// of the lineage, read from audit_logs in the core's transaction (spa_app, RLS), read only.
// customer-write.service.ts:74-86 records tier/stage from/to only when they changed, and
// audit-entry.ts:253-279 fixes the fields of these actions: explicit columns of three closed
// actions only; no other audit field leaves this file. A tag shows its current name (an archived
// tag included); a tag without a row is left out, and so is an entry left without a change.
import { ApiProperty, type SchemaObject } from '@nestjs/swagger';
import {
  CUSTOMER_STAGES,
  CUSTOMER_TIERS,
  type ProfileChange,
  type ProfileChangeItem,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { cutOf } from '../../chat/content-mask.js';
import { itemAt, TimelineActorDto, type TimelineSource } from './timeline-source.js';

type Row = Record<'id' | 'at' | 'action', string> &
  Record<'fromTier' | 'toTier' | 'fromStage' | 'toStage' | 'tagId' | 'tagName', string | null> &
  Record<'actorId' | 'actorName', string | null>;
const nameOf = cutOf(200);
const tier = z.enum(CUSTOMER_TIERS);
const stage = z.enum(CUSTOMER_STAGES);
const TAG_ACTIONS: Record<string, 'added' | 'removed'> = {
  'customer.tag_added': 'added',
  'customer.tag_removed': 'removed',
};

/** The changes of one entry; an invalid stored value throws (never swallowed). */
function changesOf(r: Row): ProfileChange[] {
  if (r.action === 'customer.updated') {
    const changes: ProfileChange[] = [];
    if (r.toTier !== null)
      changes.push({
        field: 'tier',
        from: tier.nullable().parse(r.fromTier),
        to: tier.parse(r.toTier),
      });
    if (r.toStage !== null)
      changes.push({
        field: 'stage',
        from: stage.nullable().parse(r.fromStage),
        to: stage.parse(r.toStage),
      });
    return changes;
  }
  const action = TAG_ACTIONS[r.action];
  if (action === undefined) throw new Error(`Timeline profile change of action ${r.action}`);
  const id = z.uuid().parse(r.tagId).toLowerCase();
  if (r.tagName === null) return [];
  return [{ field: 'tag', action, tag: { id, name: nameOf(r.tagName, false)! } }];
}

export const profileChangesSource: TimelineSource = {
  kind: 'profile_change',
  // customer.view, checked by the core.
  visible: () => true,
  async fetch(ctx) {
    const at = sql`a.created_at`;
    const { rows } = await ctx.tx.execute<Row>(sql`SELECT a.id::text AS "id",
        to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at",
        a.action, a.before->>'tier' AS "fromTier", a.after->>'tier' AS "toTier",
        a.before->>'stage' AS "fromStage", a.after->>'stage' AS "toStage",
        a.after->>'tagId' AS "tagId", t.name AS "tagName",
        u.id::text AS "actorId", u.full_name AS "actorName"
      FROM audit_logs a
      LEFT JOIN users u ON u.tenant_id = a.tenant_id AND a.actor_kind = 'user'
        AND u.id = a.actor_id
      LEFT JOIN customer_tag_defs t ON t.tenant_id = a.tenant_id
        AND a.action IN ('customer.tag_added', 'customer.tag_removed')
        AND t.id::text = a.after->>'tagId'
      WHERE a.object_type = 'customer' AND a.object_id = ANY(${ctx.lineage})
        AND ((a.action IN ('customer.tag_added', 'customer.tag_removed') AND t.id IS NOT NULL)
          OR (a.action = 'customer.updated'
            AND (a.after->>'tier' IS NOT NULL OR a.after->>'stage' IS NOT NULL)))
        AND ${ctx.olderThan(at, sql`a.id::text`)}
      ORDER BY a.created_at DESC, a.id::text COLLATE "C" DESC LIMIT ${ctx.limit}`);
    return rows.flatMap((r) => {
      const changes = changesOf(r);
      if (changes.length === 0) return [];
      const item: ProfileChangeItem = {
        kind: 'profile_change',
        id: r.id,
        at: itemAt(r.at),
        actor: r.actorId === null ? null : { id: r.actorId, name: nameOf(r.actorName, false)! },
        changes,
      };
      return [{ at: r.at, kind: 'profile_change' as const, id: r.id, item }];
    });
  },
};

const str = (extra: SchemaObject): SchemaObject => ({ type: 'string', ...extra });
const object = (properties: Record<string, SchemaObject>): SchemaObject => ({
  type: 'object',
  required: Object.keys(properties),
  additionalProperties: false,
  properties,
});
const fromTo = (field: string, values: readonly string[]) =>
  object({
    field: str({ enum: [field] }),
    from: str({ enum: [...values], nullable: true }),
    to: str({ enum: [...values] }),
  });
const name = str({ maxLength: 200, description: 'Phones always masked.' });
const tagChange = object({
  field: str({ enum: ['tag'] }),
  action: str({ enum: ['added', 'removed'] }),
  tag: object({ id: str({ format: 'uuid' }), name }),
});

export class ProfileChangeTimelineItemDto implements ProfileChangeItem {
  @ApiProperty({ enum: ['profile_change'] }) kind!: 'profile_change';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ type: TimelineActorDto, nullable: true }) actor!: TimelineActorDto | null;
  @ApiProperty({
    type: 'array',
    minItems: 1,
    maxItems: 2,
    items: { oneOf: [fromTo('tier', CUSTOMER_TIERS), fromTo('stage', CUSTOMER_STAGES), tagChange] },
  })
  changes!: ProfileChange[];
}
