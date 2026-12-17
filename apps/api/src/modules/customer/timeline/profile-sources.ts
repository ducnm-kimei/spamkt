// S3-13b; US-CUS-07; brainstorm §3.4; invariants 1, 2, 7. Assignee events, merges and consents of
// the lineage, read in the core's transaction (spa_app, RLS). customer.view, checked by the core,
// is the only permission of these kinds. Staff and branch names always phone-masked.
import { ApiProperty, type ApiPropertyOptions } from '@nestjs/swagger';
import {
  type AssigneeItem,
  type ConsentItem,
  CUSTOMER_ASSIGNEE_KINDS,
  type MergeItem,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { cutOf } from '../../chat/content-mask.js';
import { itemAt, TimelineActorDto, type TimelineSource } from './timeline-source.js';

const nameOf = cutOf(200);
const versionOf = cutOf(40);
const AT = (col: string) =>
  sql.raw(`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
const person = (id: string, name: string) => ({ id, name: nameOf(name, false)! });

type AssigneeRow = Pick<AssigneeItem, 'id' | 'assigneeKind' | 'action' | 'source'> & {
  at: string;
  userId: string;
  userName: string;
  actorId: string | null;
  actorName: string | null;
};

export const assigneeSource: TimelineSource = {
  kind: 'assignee',
  // customer.view, checked by the core.
  visible: () => true,
  async fetch(ctx) {
    // The actor is left out (null) when it is the assignee itself: a self assignment.
    const { rows } = await ctx.tx.execute<AssigneeRow>(sql`SELECT e.id::text AS "id",
        ${AT('e.created_at')} AS "at", e.kind AS "assigneeKind", e.action, e.source,
        u.id::text AS "userId", u.full_name AS "userName",
        a.id::text AS "actorId", a.full_name AS "actorName"
      FROM customer_assignee_events e
      JOIN users u ON u.tenant_id = e.tenant_id AND u.id = e.user_id
      LEFT JOIN users a ON a.tenant_id = e.tenant_id AND a.id = e.actor_user_id
        AND e.actor_user_id <> e.user_id
      WHERE e.customer_id = ANY(${ctx.lineage})
        AND ${ctx.olderThan(sql`e.created_at`, sql`e.id::text`)}
      ORDER BY e.created_at DESC, e.id::text COLLATE "C" DESC LIMIT ${ctx.limit}`);
    return rows.map((r) => ({
      at: r.at,
      kind: 'assignee' as const,
      id: r.id,
      item: {
        kind: 'assignee' as const,
        id: r.id,
        at: itemAt(r.at),
        user: person(r.userId, r.userName),
        assigneeKind: r.assigneeKind,
        action: r.action,
        source: r.source,
        actor: r.actorId === null ? null : person(r.actorId, r.actorName ?? ''),
      },
    }));
  },
};

type MergeRow = { id: string; at: string; actorId: string; actorName: string };

export const mergeSource: TimelineSource = {
  kind: 'merge',
  // customer.view, checked by the core.
  visible: () => true,
  async fetch(ctx) {
    // Who merged, when: never the merged profile or what moved. S15-14b: a system merge (a clean
    // provisional profile joined by Zalo globalId, no staff actor) is left out on purpose: the
    // merge item names a staff actor, and the provisional profile held no staff-made data.
    const { rows } = await ctx.tx.execute<MergeRow>(sql`SELECT m.id::text AS "id",
        ${AT('m.created_at')} AS "at", u.id::text AS "actorId", u.full_name AS "actorName"
      FROM customer_merges m JOIN users u ON u.tenant_id = m.tenant_id AND u.id = m.actor_user_id
      WHERE m.actor_kind = 'user' AND m.kept_customer_id = ANY(${ctx.lineage})
        AND ${ctx.olderThan(sql`m.created_at`, sql`m.id::text`)}
      ORDER BY m.created_at DESC, m.id::text COLLATE "C" DESC LIMIT ${ctx.limit}`);
    return rows.map((r) => ({
      at: r.at,
      kind: 'merge' as const,
      id: r.id,
      item: {
        kind: 'merge' as const,
        id: r.id,
        at: itemAt(r.at),
        actor: person(r.actorId, r.actorName),
      },
    }));
  },
};

type ConsentRow = Pick<ConsentItem, 'id' | 'consentKind' | 'status' | 'textVersion' | 'method'> & {
  at: string;
  recordedById: string;
  recordedByName: string;
  branchId: string;
  branchName: string;
};

export const consentSource: TimelineSource = {
  kind: 'consent',
  // customer.view, checked by the core (S3-12a: consent status is customer.view data).
  visible: () => true,
  async fetch(ctx) {
    const { rows } = await ctx.tx.execute<ConsentRow>(sql`SELECT c.id::text AS "id",
        ${AT('c.created_at')} AS "at", c.kind AS "consentKind", c.status,
        c.text_version AS "textVersion", c.method,
        u.id::text AS "recordedById", u.full_name AS "recordedByName",
        b.id::text AS "branchId", b.name AS "branchName"
      FROM consents c
      JOIN users u ON u.tenant_id = c.tenant_id AND u.id = c.recorded_by
      JOIN branches b ON b.tenant_id = c.tenant_id AND b.id = c.branch_id
      WHERE c.customer_id = ANY(${ctx.lineage})
        AND c.kind = 'clinical_data'
        AND ${ctx.olderThan(sql`c.created_at`, sql`c.id::text`)}
      ORDER BY c.created_at DESC, c.id::text COLLATE "C" DESC LIMIT ${ctx.limit}`);
    return rows.map((r) => ({
      at: r.at,
      kind: 'consent' as const,
      id: r.id,
      item: {
        kind: 'consent' as const,
        id: r.id,
        at: itemAt(r.at),
        consentKind: r.consentKind,
        status: r.status,
        textVersion: versionOf(r.textVersion, false)!,
        method: r.method,
        recordedBy: person(r.recordedById, r.recordedByName),
        branch: person(r.branchId, r.branchName),
      },
    }));
  },
};

const MASKED_NAME = { maxLength: 200, description: 'Phones always masked.' } as const;
// Inline schema: a named class would register one more OpenAPI component.
const BRANCH_SCHEMA: ApiPropertyOptions = {
  type: 'object',
  required: ['id', 'name'],
  properties: { id: { type: 'string', format: 'uuid' }, name: { ...MASKED_NAME } },
};

export class AssigneeTimelineItemDto implements AssigneeItem {
  @ApiProperty({ enum: ['assignee'] }) kind!: 'assignee';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ type: TimelineActorDto, description: 'The assignee.' }) user!: TimelineActorDto;
  @ApiProperty({ enum: [...CUSTOMER_ASSIGNEE_KINDS] })
  assigneeKind!: AssigneeItem['assigneeKind'];
  @ApiProperty({ enum: ['assigned', 'unassigned'] }) action!: AssigneeItem['action'];
  @ApiProperty({ enum: ['self_first_reply', 'manager', 'system'] }) source!: AssigneeItem['source'];
  @ApiProperty({ type: TimelineActorDto, nullable: true, description: 'null: self assignment.' })
  actor!: TimelineActorDto | null;
}

export class MergeTimelineItemDto implements MergeItem {
  @ApiProperty({ enum: ['merge'] }) kind!: 'merge';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ type: TimelineActorDto }) actor!: TimelineActorDto;
}

export class ConsentTimelineItemDto implements ConsentItem {
  @ApiProperty({ enum: ['consent'] }) kind!: 'consent';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ enum: ['clinical_data'] }) consentKind!: ConsentItem['consentKind'];
  @ApiProperty({ enum: ['granted', 'withdrawn'] }) status!: ConsentItem['status'];
  @ApiProperty({ maxLength: 40 }) textVersion!: string;
  @ApiProperty({ enum: ['staff_attested', 'customer_link', 'paper'] })
  method!: ConsentItem['method'];
  @ApiProperty({ type: TimelineActorDto }) recordedBy!: TimelineActorDto;
  @ApiProperty(BRANCH_SCHEMA) branch!: { id: string; name: string };
}
