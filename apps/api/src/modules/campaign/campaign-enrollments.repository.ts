// S7-06f; CLAUDE.md invariants 1, 2, 7. Read under withTenant after campaign authorization.
// Enrollment state needs no customer grant; names and always-masked phones do.
import {
  type CampaignEnrollmentQuery,
  type CampaignEnrollmentReadDto,
  customerListName,
  maskPhone,
  maskPhonesInText,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { encodeInboxCursor, type InboxCursor } from '../chat/inbox-cursor.js';
import { type CustomerAccess, customerScopeWhere } from '../customer/customer-scope.js';

const iso = (column: string) =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
type EnrollmentRow = Omit<CampaignEnrollmentReadDto, 'name' | 'phone' | 'shortId'> & {
  nickname: string | null;
  fullName: string | null;
  displayName: string | null;
  customerCode: string | null;
  phone: string | null;
  cursorAt: string;
};

export async function listEnrollments(
  tx: Tx,
  campaignId: string,
  customerAccess: CustomerAccess | undefined,
  filter: Pick<CampaignEnrollmentQuery, 'currentStep' | 'status' | 'reason'>,
  limit: number,
  after: InboxCursor | undefined,
) {
  const seen = customerAccess === undefined ? sql`false` : customerScopeWhere(customerAccess);
  const step =
    filter.currentStep === undefined
      ? sql``
      : sql`AND campaign_enrollments.current_step = ${filter.currentStep}`;
  const status =
    filter.status === undefined ? sql`` : sql`AND campaign_enrollments.status = ${filter.status}`;
  const reason =
    filter.reason === undefined
      ? sql``
      : sql`AND campaign_enrollments.stop_reason = ${filter.reason}`;
  const cursor =
    after === undefined
      ? sql``
      : sql`AND (campaign_enrollments.created_at, campaign_enrollments.id)
          < (${after.at}::timestamptz, ${after.id}::uuid)`;
  const { rows } = await tx.execute<EnrollmentRow>(sql`
    SELECT campaign_enrollments.id::text AS id,
      campaign_enrollments.customer_id::text AS "customerId",
      CASE WHEN ${seen} THEN customers.nickname END AS nickname,
      CASE WHEN ${seen} THEN customers.full_name END AS "fullName",
      CASE WHEN ${seen} THEN customers.display_name END AS "displayName",
      CASE WHEN ${seen} THEN customers.customer_code END AS "customerCode",
      CASE WHEN ${seen} THEN (SELECT i.value FROM customer_identities i
        WHERE i.tenant_id = customers.tenant_id AND i.customer_id = customers.id
          AND i.kind = 'phone' ORDER BY i.created_at, i.id LIMIT 1) END AS phone,
      campaign_enrollments.trigger_type AS "triggerType",
      campaign_enrollments.current_step AS "currentStep", campaign_enrollments.status,
      campaign_enrollments.stop_reason AS "stopReason",
      CASE WHEN ${seen} THEN ${iso('campaign_enrollments.anchor_at')} END AS "anchorAt",
      ${iso('campaign_enrollments.created_at')} AS "createdAt",
      ${iso('campaign_enrollments.ended_at')} AS "endedAt",
      to_char(campaign_enrollments.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        AS "cursorAt"
    FROM campaign_enrollments
    JOIN customers ON customers.tenant_id = campaign_enrollments.tenant_id
      AND customers.id = campaign_enrollments.customer_id
    WHERE campaign_enrollments.campaign_id = ${campaignId}::uuid
      AND campaign_enrollments.status IN ('active', 'completed', 'stopped')
      AND campaign_enrollments.stop_reason IS DISTINCT FROM 'baseline'
      ${step} ${status} ${reason} ${cursor}
    ORDER BY campaign_enrollments.created_at DESC, campaign_enrollments.id DESC
    LIMIT ${limit + 1}`);
  const head = rows.slice(0, limit);
  const last = head.at(-1);
  return {
    items: head.map((row): CampaignEnrollmentReadDto => ({
      id: row.id,
      customerId: row.customerId,
      shortId: row.customerId.slice(0, 4),
      name: customerListName(row, maskPhonesInText).label,
      phone: row.phone === null ? null : maskPhone(row.phone),
      triggerType: row.triggerType,
      currentStep: row.currentStep,
      status: row.status,
      stopReason: row.stopReason,
      anchorAt: row.anchorAt,
      createdAt: row.createdAt,
      endedAt: row.endedAt,
    })),
    nextCursor:
      rows.length > limit && last !== undefined ? encodeInboxCursor(last.cursorAt, last.id) : null,
  };
}
