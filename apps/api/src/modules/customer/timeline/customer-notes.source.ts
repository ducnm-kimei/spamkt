// S3-13a; US-CUS-07; brainstorm §3.4; invariants 1, 2, 7. Customer notes of the lineage, deleted
// ones left out, read in the core's transaction; body and author name always phone-masked.
import { ApiProperty } from '@nestjs/swagger';
import type { CustomerNoteItem } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { cutOf } from '../../chat/content-mask.js';
import { itemAt, TimelineActorDto, type TimelineSource } from './timeline-source.js';

type Row = { id: string; at: string; body: string; authorId: string; authorName: string };
const bodyOf = cutOf(4000);
const nameOf = cutOf(200);

export const customerNotesSource: TimelineSource = {
  kind: 'customer_note',
  // customer.view is checked by the core.
  visible: () => true,
  async fetch(ctx) {
    const { rows } = await ctx.tx.execute<Row>(sql`SELECT n.id::text AS "id",
        to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at",
        n.body, u.id::text AS "authorId", u.full_name AS "authorName"
      FROM customer_notes n JOIN users u ON u.tenant_id = n.tenant_id AND u.id = n.author_user_id
      WHERE n.customer_id = ANY(${ctx.lineage}) AND n.deleted_at IS NULL
        AND ${ctx.olderThan(sql`n.created_at`, sql`n.id::text`)}
      ORDER BY n.created_at DESC, n.id::text COLLATE "C" DESC LIMIT ${ctx.limit}`);
    return rows.map((r) => ({
      at: r.at,
      kind: 'customer_note' as const,
      id: r.id,
      item: {
        kind: 'customer_note' as const,
        id: r.id,
        at: itemAt(r.at),
        author: { id: r.authorId, name: nameOf(r.authorName, false)! },
        body: bodyOf(r.body, false)!,
      },
    }));
  },
};

export class CustomerNoteTimelineItemDto implements CustomerNoteItem {
  @ApiProperty({ enum: ['customer_note'] }) kind!: 'customer_note';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ type: TimelineActorDto }) author!: TimelineActorDto;
  @ApiProperty({ maxLength: 4000, description: 'Phones always masked.' }) body!: string;
}
