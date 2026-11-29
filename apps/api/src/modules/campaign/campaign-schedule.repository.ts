// S6-08c; CLAUDE.md invariants 1, 6. Entering scheduled/running: the per-branch active limit under
// a transaction lock, the segment snapshot source and the campaign.dispatch job (outbox, same tx).
// S7-06d: activateContinuous, the continuous approval/schedule/resume transaction (no dispatch).
import * as shared from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { enqueue } from '../../platform/queue/index.js';
import type { AuditContext } from '../audit/audit-entry.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { applyCampaignTransition } from './campaign-transition.repository.js';
import { type CampaignRow, channelAccountUsable, findCampaign } from './campaign.repository.js';
import { tenantCampaignSettings } from './segment-preview.repository.js';

const tenantOf = async (tx: Tx) =>
  (await tx.execute<{ id: string }>(sql`SELECT current_setting('app.tenant_id') AS id`)).rows[0]!
    .id;

/** Serializes every entry into scheduled/running of one branch until commit. */
export async function lockActive(tx: Tx, branchId: string): Promise<void> {
  const key = `campaign_active:${(await tenantOf(tx)).toLowerCase()}:${branchId.toLowerCase()}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`);
}

/** Scheduled or running campaigns of the branch, other than `excludeId`. */
export async function activeCount(tx: Tx, branchId: string, excludeId: string): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM campaigns
    WHERE branch_id = ${branchId}::uuid AND status IN ('scheduled', 'running')
      AND id <> ${excludeId}::uuid`);
  return rows[0]?.n ?? 0;
}

/**
 * The segment's filter when it is still active (no scope: the campaign row was already checked).
 * FOR SHARE conflicts with the FOR NO KEY UPDATE that segment edit/archive takes before
 * `segmentInUse`, so an approval and an archive of the same segment serialize: the later one
 * re-reads the committed state (archived → no row → 422; scheduled campaign → 409 SEGMENT_IN_USE).
 */
export async function activeSegment(
  tx: Tx,
  segmentId: string,
): Promise<{ filter: unknown; filterVersion: number } | undefined> {
  const { rows } = await tx.execute<{ filter: unknown; filterVersion: number }>(
    sql`SELECT filter, filter_version::int AS "filterVersion" FROM segments
      WHERE id = ${segmentId}::uuid AND status = 'active' FOR SHARE`,
  );
  return rows[0];
}

/**
 * One dispatch job per campaign version (uuidv5 of id + version): a repeat of the same transition
 * adds nothing, a later resume (new version) adds a new job. `enqueue` has no delay: the S6-09
 * handler waits until `starts_at` and rechecks the status before building recipients.
 */
export async function enqueueCampaignDispatch(
  tx: Tx,
  campaignId: string,
  version: number,
  slot?: string,
): Promise<void> {
  await enqueue(
    tx,
    { tenantId: await tenantOf(tx), type: 'campaign.dispatch', version: 1, data: { campaignId } },
    undefined,
    {
      jobId: uuidv5(
        `${campaignId.toLowerCase()}/dispatch/${version}${slot === undefined ? '' : `/${slot}`}`,
        uuidv5.URL,
      ),
    },
  );
}

export async function enqueueCampaignTick(
  tx: Tx,
  campaignId: string,
  version: number,
  slot: string,
): Promise<void> {
  await enqueue(
    tx,
    {
      tenantId: await tenantOf(tx),
      type: 'campaign.tick',
      version: 1,
      data: { campaignId, version, slot },
    },
    undefined,
    { jobId: uuidv5(`${campaignId.toLowerCase()}/tick/${version}/${slot}`, uuidv5.URL) },
  );
}

/** True when the dispatch already snapshotted recipients (the campaign has run at least once). */
export async function hasRecipients(tx: Tx, campaignId: string): Promise<boolean> {
  const { rows } = await tx.execute(
    sql`SELECT 1 FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid LIMIT 1`,
  );
  return rows.length > 0;
}

const C = shared.CAMPAIGN_ERROR_CODES;
const fail = (status: number, code: string) => new AppException(status, code);
const ENTRY_FROM = {
  approve: ['pending_approval'],
  schedule: ['draft', 'rejected'],
  resume: ['paused', 'auto_paused'],
} as const;

export interface ContinuousActivation {
  campaignId: string;
  /** The version the caller saw; compared with the row re-read under its lock. */
  version: number;
  entry: 'approve' | 'schedule' | 'resume';
  actorUserId: string;
  /** Roles the caller holds at the branch (permission/policy checked by the service). */
  roles?: readonly shared.CampaignActorRole[];
  linkOrigin?: string | null;
  context?: AuditContext | undefined;
}

/**
 * Continuous campaign (event/drip/reactivation) into running. Called by the service only after its
 * permission, plan, scope, approval policy and closed rollout gate. Row lock and re-read first (the
 * loser of a race gets VERSION_CONFLICT), then the status table, sending account, end date (at most
 * 90 days from this approval, after the first start), segment snapshot source and the branch lock
 * with at most 5 scheduled|running of any kind. Continuous entry writes its current-slot tick in
 * the same transaction; it never depends on recipients or enrollments existing.
 */
export async function activateContinuous(
  tx: Tx,
  audit: AuditWriter,
  input: ContinuousActivation,
): Promise<CampaignRow> {
  const { entry, actorUserId } = input;
  const row = await findCampaign(tx, sql`true`, input.campaignId, true);
  if (row === undefined) throw scopedNotFound();
  if (row.kind === 'broadcast') throw fail(422, C.CAMPAIGN_KIND_UNAVAILABLE);
  if (row.version !== input.version) throw fail(409, C.VERSION_CONFLICT);
  if (!(ENTRY_FROM[entry] as readonly string[]).includes(row.status))
    throw fail(409, C.INVALID_TRANSITION);
  const sameId = (a: string | null) => a !== null && a.toLowerCase() === actorUserId.toLowerCase();
  const check = shared.checkCampaignTransition({
    from: row.status,
    to: 'running',
    kind: row.kind,
    roles: input.roles ?? ['approve'],
    isCreator: sameId(row.createdBy),
    isPausedBy: sameId(row.pausedBy),
    editedSinceApproval: row.editedSinceApproval,
  });
  if (!check.ok) throw fail(check.code === 'CAMPAIGN_SELF_APPROVAL' ? 403 : 409, check.code);
  if (!(await channelAccountUsable(tx, row.channelAccountId, row.branchId)))
    throw fail(422, C.CAMPAIGN_CHANNEL_UNAVAILABLE);
  const now = Date.now();
  const endsAt = row.endsAt === null ? null : Date.parse(row.endsAt);
  if (entry === 'resume') {
    // Resume is no approval: the approved window stands, but an ended campaign cannot restart.
    if (endsAt === null || !(endsAt > now)) throw fail(422, C.END_DATE_INVALID);
  } else {
    const startsAt =
      row.approvedAt === null || row.startsAt === null ? now : Date.parse(row.startsAt);
    const end = shared.checkCampaignEndDate({ activationAt: now, startsAt, endsAt });
    if (!end.ok) throw fail(422, end.code);
  }
  const at = new Date(now).toISOString();
  const set: SQL[] = [
    sql`pause_reason = NULL, paused_at = NULL, paused_by = NULL`,
    sql`segment_baseline_at = NULL`,
  ];
  if (entry !== 'resume') {
    let filter: { filter: unknown; filterVersion: number } | null = null;
    if (row.segmentId !== null) {
      const segment = await activeSegment(tx, row.segmentId);
      if (
        segment === undefined ||
        !shared.parseSegmentFilter(segment.filterVersion, segment.filter).ok
      )
        throw fail(422, C.CAMPAIGN_SEGMENT_UNAVAILABLE);
      filter = segment;
    }
    const settings = shared.effectiveCampaignSettings(await tenantCampaignSettings(tx));
    const rules = {
      sendWindowStart: settings.sendWindowStart,
      sendWindowEnd: settings.sendWindowEnd,
      maxPerCustomer7d: settings.maxPerCustomer7d,
      autoPauseErrorPct: settings.autoPauseErrorPct,
    };
    set.push(
      sql`filter_snapshot = ${filter === null ? null : JSON.stringify(filter.filter)}::jsonb,
        filter_version = ${filter?.filterVersion ?? null}::int,
        rules_snapshot = ${JSON.stringify(rules)}::jsonb, approved_by = ${actorUserId}::uuid,
        approved_at = ${at}::timestamptz, starts_at = CASE WHEN approved_at IS NULL
          THEN ${at}::timestamptz ELSE COALESCE(starts_at, ${at}::timestamptz) END,
        edited_since_approval = false, rejection_reason = NULL`,
    );
    if (input.linkOrigin !== undefined) set.push(sql`link_origin = ${input.linkOrigin}`);
  }
  await lockActive(tx, row.branchId);
  if ((await activeCount(tx, row.branchId, row.id)) >= shared.CAMPAIGN_LIMITS.activePerBranch)
    throw fail(409, C.CAMPAIGN_LIMIT_REACHED);
  if (entry !== 'resume') await skipRemovedSteps(tx, row.id, row.steps.length);
  const saved = await applyCampaignTransition(tx, audit, {
    row,
    to: 'running',
    version: input.version,
    actorUserId,
    reasonCode: entry === 'schedule' ? 'direct' : null,
    set,
    audit:
      entry === 'resume'
        ? { action: 'campaign.resumed', after: { from: row.status as 'paused' | 'auto_paused' } }
        : { action: 'campaign.approved' },
    context: input.context,
  });
  await enqueueCampaignTick(tx, saved.id, saved.version, shared.campaignTickSlot(now));
  return saved;
}

/**
 * Approved steps beyond the new count: their unsent recipients (pending, or queued without a
 * message) are skipped as steps_changed. A recipient with a message, and every enrollment, customer
 * and due time, stay as they are. Lock order campaign → enrollments (by id) → recipients (by id).
 */
async function skipRemovedSteps(tx: Tx, campaignId: string, steps: number): Promise<void> {
  await tx.execute(sql`SELECT id FROM campaign_enrollments WHERE campaign_id = ${campaignId}::uuid
    ORDER BY id FOR UPDATE`);
  await tx.execute(sql`UPDATE campaign_recipients r SET status = 'skipped',
      reason_code = 'steps_changed', decided_at = clock_timestamp(), updated_at = clock_timestamp()
    FROM (SELECT id FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid
        AND step_no > ${steps}
        AND (status = 'pending' OR (status = 'queued' AND message_id IS NULL))
      ORDER BY id FOR UPDATE) l
    WHERE r.id = l.id`);
}
