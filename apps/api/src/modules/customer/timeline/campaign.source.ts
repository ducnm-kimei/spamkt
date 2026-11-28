// S7-13: a campaign message sent or failed to the customer (every profile of the lineage). The
// name only with campaign.create or campaign.approve over the campaign's branch; never content,
// reason or campaign id. Customer visibility is the core's (customer.view).
import { ApiProperty } from '@nestjs/swagger';
import type { CampaignItem } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { keyCovers } from '../../campaign/campaign-scope.js';
import { cutOf } from '../../chat/content-mask.js';
import { itemAt, type TimelineSource } from './timeline-source.js';

type Row = { id: string; at: string; status: string; name: string; branchId: string };

export const campaignSource: TimelineSource = {
  kind: 'campaign',
  visible: () => true,
  async fetch(ctx) {
    const { rows } = await ctx.tx.execute<Row>(sql`SELECT r.id::text AS "id",
        to_char(COALESCE(r.message_sent_at, r.decided_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at",
        r.status AS "status", c.name AS "name", c.branch_id::text AS "branchId"
      FROM campaign_recipients r
      JOIN campaigns c ON c.tenant_id = r.tenant_id AND c.id = r.campaign_id
      WHERE r.customer_id = ANY(${ctx.lineage}) AND r.status IN ('sent', 'failed')
        AND ${ctx.olderThan(sql`COALESCE(r.message_sent_at, r.decided_at)`, sql`r.id::text`)}
      ORDER BY COALESCE(r.message_sent_at, r.decided_at) DESC, r.id::text COLLATE "C" DESC
      LIMIT ${ctx.limit}`);
    return rows.map((r) => {
      const named =
        keyCovers(ctx.effective, 'campaign.create', r.branchId) ||
        keyCovers(ctx.effective, 'campaign.approve', r.branchId);
      return {
        at: r.at,
        kind: 'campaign' as const,
        id: r.id,
        item: {
          kind: 'campaign' as const,
          id: r.id,
          at: itemAt(r.at),
          campaignName: named ? cutOf(200)(r.name, false)! : null,
          status: r.status as 'sent' | 'failed',
        },
      };
    });
  },
};

export class CampaignTimelineItemDto implements CampaignItem {
  @ApiProperty({ enum: ['campaign'] }) kind!: 'campaign';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ maxLength: 200, nullable: true, type: String }) campaignName!: string | null;
  @ApiProperty({ enum: ['sent', 'failed'] }) status!: 'sent' | 'failed';
}
