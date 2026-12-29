// S7-11a; campaign aggregates only, read inside the service's scoped withTenant transaction.
import { type EffectivePermissions, scopeOf } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { campaignViewWhere } from './campaign-scope.js';
import { recipientUnknownCodeSql, recipientUnknownSql } from './campaign-unknown.js';

export type CampaignReportRange = { start: string; end: string };

/** Shared attribution join: one link is assigned to the first sent step in its conversation. */
export const BOOKING_ATTRIBUTION_SQL = sql`FROM booking_links bl
  -- Per-link lookup on appointments_booking_link_idx. OFFSET 0 stops the planner from flattening this
  -- into a plain join, where it dropped booking_link_id from the index condition and scanned every
  -- appointment of the tenant once per link (1.5 s at 3,500 links / 1,200 appointments).
  JOIN LATERAL (
    SELECT ap.created_at, ap.status
    FROM appointments ap
    WHERE ap.tenant_id = bl.tenant_id AND ap.booking_link_id = bl.id
      AND ap.source = 'booking_link'
    OFFSET 0
  ) a ON true
  JOIN LATERAL (
    SELECT r.step_no, r.message_sent_at
    FROM campaign_recipients r
    -- IS NOT DISTINCT FROM is not indexable on purpose: with campaign_id as an index equality the
    -- planner picked campaign_recipients_campaign_step_status_idx and read all of the campaign's
    -- recipients once per link (0.7 s). Only campaign_recipients_sent_conversation_idx remains usable.
    WHERE r.tenant_id = bl.tenant_id AND r.campaign_id IS NOT DISTINCT FROM bl.campaign_id
      AND r.conversation_id = bl.conversation_id AND r.status = 'sent'
      -- 5 minutes of tolerance: message_sent_at is stamped by the API host, bl.created_at by the DB.
      AND r.message_sent_at >= bl.created_at - interval '5 minutes'
    ORDER BY r.message_sent_at
    LIMIT 1
  ) r ON true
  WHERE a.created_at >= r.message_sent_at
    AND a.created_at < r.message_sent_at + interval '7 days'`;

const visibleCampaignIds = (
  p: EffectivePermissions,
  userId: string,
  branchFilter?: readonly string[],
) => sql`SELECT id FROM campaigns WHERE ${campaignViewWhere(p, userId)}
  ${branchFilter === undefined ? sql`` : sql`AND branch_id = ANY(${sql.param([...branchFilter])}::uuid[])`}`;

/** The totals report and dashboard share attribution, scope and appointment creation bounds. */
const bookingCountsSql = (campaignIds: SQL, range: CampaignReportRange) => sql`
  SELECT count(*)::int AS bookings,
    (count(*) FILTER (WHERE a.status = 'completed'))::int AS completed
  ${BOOKING_ATTRIBUTION_SQL} AND bl.campaign_id IN (${campaignIds})
    AND a.created_at >= ${range.start}::timestamptz AND a.created_at < ${range.end}::timestamptz`;

export async function campaignTotals(
  tx: Tx,
  p: EffectivePermissions,
  userId: string,
  branchFilter: readonly string[] | undefined,
  range: CampaignReportRange,
) {
  const { rows } = await tx.execute<{
    campaigns: number;
    sent: number;
    unknown: number;
    replied: number;
    bookings: number;
    bookingsCompleted: number;
  }>(sql`WITH c AS (${visibleCampaignIds(p, userId, branchFilter)})
    SELECT (SELECT count(*)::int FROM c) AS campaigns, recipients.sent, recipients.unknown,
      recipients.replied, bookings.bookings, bookings.completed AS "bookingsCompleted"
    FROM (SELECT (count(*) FILTER (WHERE NOT s.unk))::int AS sent,
        (count(*) FILTER (WHERE s.unk))::int AS unknown,
        (count(s.replied_at) FILTER (WHERE NOT s.unk))::int AS replied
      FROM (SELECT r.replied_at, ${recipientUnknownSql('r')} AS unk
        FROM campaign_recipients r WHERE r.campaign_id IN (SELECT id FROM c) AND r.status = 'sent'
          AND r.message_sent_at >= ${range.start}::timestamptz
          AND r.message_sent_at < ${range.end}::timestamptz
        -- OFFSET 0: no flattening, so the message lookup behind unk runs once per recipient.
        OFFSET 0) s) recipients
    CROSS JOIN (${bookingCountsSql(sql`SELECT id FROM c`, range)}) bookings`);
  return rows[0]!;
}

export function campaignBookingsCardSql(
  p: EffectivePermissions,
  userId: string,
  w: { weekStart: string; dayEnd: string },
): SQL | undefined {
  if (scopeOf(p, 'campaign.create') === undefined && scopeOf(p, 'campaign.approve') === undefined)
    return undefined;
  return sql`SELECT json_build_object('bookings', bookings, 'completed', completed)
    FROM (${bookingCountsSql(visibleCampaignIds(p, userId), { start: w.weekStart, end: w.dayEnd })}) b`;
}

export async function campaignReportRows(
  tx: Tx,
  campaignId: string,
  range: CampaignReportRange | undefined,
) {
  const recipientRange = range
    ? sql`AND coalesce(campaign_recipients.decided_at, campaign_recipients.due_at,
          campaign_recipients.created_at) >= ${range.start}::timestamptz
        AND coalesce(campaign_recipients.decided_at, campaign_recipients.due_at,
          campaign_recipients.created_at) < ${range.end}::timestamptz`
    : sql``;
  const { rows: recipients } = await tx.execute<{
    stepNo: number;
    status: string;
    reasonCode: string | null;
    unknownCode: string | null;
    n: number;
    replied: number;
  }>(sql`SELECT campaign_recipients.step_no::int AS "stepNo", campaign_recipients.status,
      campaign_recipients.reason_code AS "reasonCode",
      ${recipientUnknownCodeSql('campaign_recipients')} AS "unknownCode", count(*)::int AS n,
      count(campaign_recipients.replied_at)::int AS replied
    FROM campaign_recipients
    WHERE campaign_recipients.campaign_id = ${campaignId}::uuid ${recipientRange}
    GROUP BY 1, 2, 3, 4`);

  const bookingRange = range
    ? sql`AND a.created_at >= ${range.start}::timestamptz AND a.created_at < ${range.end}::timestamptz`
    : sql``;
  const { rows: bookings } = await tx.execute<{
    stepNo: number;
    bookings: number;
    completed: number;
  }>(sql`SELECT r.step_no::int AS "stepNo", count(*)::int AS bookings,
      (count(*) FILTER (WHERE a.status = 'completed'))::int AS completed
    ${BOOKING_ATTRIBUTION_SQL}
      AND bl.campaign_id = ${campaignId}::uuid ${bookingRange}
    GROUP BY 1`);

  const { rows: atStep } = await tx.execute<{ stepNo: number; n: number }>(sql`
    SELECT current_step::int AS "stepNo", count(*)::int AS n
    FROM campaign_enrollments
    WHERE campaign_id = ${campaignId}::uuid AND status = 'active'
      AND stop_reason IS DISTINCT FROM 'baseline'
    GROUP BY 1`);

  return { recipients, bookings, atStep };
}
