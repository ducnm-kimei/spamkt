// S7-09a; CLAUDE.md invariants 1, 6, 7; erd.md decisions 42, 50, 51. Caller owns the tenant
// transaction. Lock order: campaign advisory -> campaign FOR SHARE -> survivor FOR NO KEY UPDATE
// -> enrollment -> recipient. Nothing is logged; birth_date never leaves SQL/planBirthday.
import {
  buildSegmentWhere,
  CAMPAIGN_LIMITS,
  enrollmentSourceKey,
  localDateTimeToUtcMs,
  parseSegmentFilter,
  planBirthday,
  planEnrollment,
  stepDueAt,
  utcMsToLocal,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { feedRules } from './campaign-feed.repository.js';
import { whereFragment } from './segment-preview.repository.js';

export type DailyTrigger = 'birthday' | 'reactivation' | 'segment_entry';
export type EnrollDailyResult = 'enrolled' | 'cap' | 'stopped' | 'skip';
const DAILY_TRIGGERS: readonly DailyTrigger[] = ['birthday', 'reactivation', 'segment_entry'];
const iso = (ms: number) => new Date(ms).toISOString();

export async function enrollDaily(
  tx: Tx,
  input: { campaignId: string; version: number; customerId: string; now: number },
): Promise<EnrollDailyResult> {
  const campaignId = input.campaignId.toLowerCase();
  const { now } = input;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
    'campaign_enroll:' || lower(current_setting('app.tenant_id')) || ':' || ${campaignId}, 0))`);
  const campaign = await tx.execute<{
    status: string;
    version: number;
    kind: string;
    account: string;
    trigger: { type: string } | null;
    steps: { delayDays: number }[] | null;
    filterSnapshot: unknown;
    filterVersion: number | null;
    rulesSnapshot: Record<string, unknown> | null;
    endsAt: number | null;
  }>(sql`SELECT status, version, kind, channel_account_id::text AS account, trigger, steps,
      filter_snapshot AS "filterSnapshot", filter_version AS "filterVersion",
      rules_snapshot AS "rulesSnapshot", (extract(epoch FROM ends_at) * 1000)::float8 AS "endsAt"
    FROM campaigns WHERE id = ${campaignId}::uuid FOR SHARE`);
  const c = campaign.rows[0];
  if (
    c?.status !== 'running' ||
    c.version !== input.version ||
    c.kind === 'broadcast' ||
    !DAILY_TRIGGERS.some((trigger) => trigger === c.trigger?.type)
  )
    return 'stopped';
  // Later S7-09 phases implement the other daily sources; keep their gate closed here.
  if (c.trigger?.type !== 'birthday') return 'skip';
  const first = c.steps?.[0];
  if (first === undefined || c.endsAt === null) return 'skip';

  const root = await tx.execute<{ id: string }>(sql`SELECT coalesce(merged_into_id, id)::text AS id
    FROM customers WHERE id = ${input.customerId}::uuid`);
  const survivor = root.rows[0]?.id;
  if (survivor === undefined) return 'skip';
  const kept = await tx.execute<{ unmerged: boolean; birthDate: string | null }>(sql`SELECT
      merged_into_id IS NULL AS unmerged, to_char(birth_date, 'YYYY-MM-DD') AS "birthDate"
    FROM customers WHERE id = ${survivor}::uuid FOR NO KEY UPDATE`);
  const customer = kept.rows[0];
  if (customer?.unmerged !== true) return 'skip';
  const lineage = await tx.execute<{ id: string }>(sql`WITH RECURSIVE lineage(id) AS (
      SELECT ${survivor}::uuid
      UNION
      SELECT c.id FROM lineage l JOIN customers c
        ON c.tenant_id = current_setting('app.tenant_id')::uuid AND c.merged_into_id = l.id
    ) SELECT id::text AS id FROM lineage`);
  const chainCustomerIds = lineage.rows.map((row) => row.id);

  const thread = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (
    SELECT 1 FROM conversations WHERE customer_id = ${survivor}::uuid
      AND channel_account_id = ${c.account}::uuid AND thread_type = 'user') AS found`);
  if (thread.rows[0]?.found !== true) return 'skip';
  if (c.filterSnapshot !== null) {
    const parsed = parseSegmentFilter(c.filterVersion ?? 0, c.filterSnapshot);
    if (!parsed.ok) return 'skip';
    const matches = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (
      SELECT 1 FROM customers c WHERE c.id = ${survivor}::uuid
        AND ${whereFragment(buildSegmentWhere(parsed.filter))}) AS found`);
    if (matches.rows[0]?.found !== true) return 'skip';
  }
  const rules = await feedRules(tx, { rulesSnapshot: c.rulesSnapshot });
  const plan = planBirthday({
    birthDate: customer.birthDate,
    now,
    windowStart: rules.sendWindowStart,
    windowEnd: rules.sendWindowEnd,
  });
  if (plan === null) return 'skip';
  const sourceKey = enrollmentSourceKey({ trigger: 'birthday', year: plan.year });
  const dueAt = stepDueAt(plan.anchorAt, { delayDays: first.delayDays });
  const existing = await tx.execute<{
    campaignId: string;
    customerId: string;
    sourceKey: string;
  }>(sql`SELECT campaign_id::text AS "campaignId", customer_id::text AS "customerId",
      source_key AS "sourceKey" FROM campaign_enrollments
    WHERE campaign_id = ${campaignId}::uuid AND customer_id = ANY(${sql.param(chainCustomerIds)}::uuid[])`);
  if (
    !planEnrollment({
      now,
      dueAt,
      endsAt: c.endsAt,
      campaignId,
      campaignStatus: 'running',
      sourceKey,
      survivorCustomerId: survivor,
      chainCustomerIds,
      existing: existing.rows,
    }).enroll
  )
    return 'skip';

  const midnight = localDateTimeToUtcMs(utcMsToLocal(now).date, 0);
  const count = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n
    FROM campaign_enrollments WHERE campaign_id = ${campaignId}::uuid AND status <> 'excluded'
      AND created_at >= ${iso(midnight)}::timestamptz`);
  if ((count.rows[0]?.n ?? 0) >= CAMPAIGN_LIMITS.recipientsPerCampaign) return 'cap';
  const inserted = await tx.execute<{ id: string }>(sql`INSERT INTO campaign_enrollments
      (id, tenant_id, campaign_id, customer_id, source_key, trigger_type, anchor_at, status, current_step)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${campaignId}::uuid,
      ${survivor}::uuid, ${sourceKey}, 'birthday', ${iso(plan.anchorAt)}::timestamptz, 'active', 1)
    ON CONFLICT (tenant_id, campaign_id, source_key, customer_id) DO NOTHING RETURNING id::text AS id`);
  const enrollmentId = inserted.rows[0]?.id;
  if (enrollmentId === undefined) return 'skip';
  await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
      channel_account_id, customer_id, enrollment_id, step_no, due_at, status)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${campaignId}::uuid,
      ${c.account}::uuid, ${survivor}::uuid, ${enrollmentId}::uuid, 1, ${iso(dueAt)}::timestamptz, 'pending')
    ON CONFLICT (tenant_id, campaign_id, enrollment_id, step_no) WHERE enrollment_id IS NOT NULL
    DO NOTHING`);
  return 'enrolled';
}

/** Only ids leave the candidate query. Eligibility is checked again under the survivor lock. */
export async function birthdayCandidates(
  tx: Tx,
  input: {
    campaignId: string;
    accountId: string;
    year: number;
    monthDays: string[];
    after: string | null;
    limit: number;
  },
): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT DISTINCT c.id::text AS id
    FROM conversations cv JOIN customers c ON c.tenant_id = cv.tenant_id AND c.id = cv.customer_id
    WHERE cv.channel_account_id = ${input.accountId}::uuid AND cv.thread_type = 'user'
      AND c.merged_into_id IS NULL AND to_char(c.birth_date, 'MM-DD') = ANY(${sql.param(input.monthDays)}::text[])
      AND NOT EXISTS (SELECT 1 FROM campaign_enrollments e WHERE e.campaign_id = ${input.campaignId}::uuid
        AND e.customer_id = c.id AND e.source_key = ${`birthday:${input.year}`})
      AND (${input.after}::uuid IS NULL OR c.id > ${input.after}::uuid)
    ORDER BY id LIMIT ${input.limit}`);
  return rows.map((row) => row.id);
}
