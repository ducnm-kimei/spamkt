// S6-11a; CLAUDE.md invariants 1, 2, 7. Durable job: in-app notifications for a campaign that was
// submitted, decided or auto-paused. Recipients come from each user's CURRENT permissions when the
// job runs. The job, notifications and bell carry ids and codes only: never the name, template,
// rejection reason or pause reason. S6-11b: each new row enqueues push.notify in this transaction.
import { CAMPAIGN_PUSH_KINDS, effectiveCampaignSettings, JOB_CATALOGUE } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue, type JobHandlers, type JobRunner } from '../../platform/queue/index.js';
import { NOTIFICATIONS_CHANGED_EVENT, writeChatEvent } from '../chat/chat-events.js';
import { enqueueNotificationPush } from '../chat/notifications/notifications.repository.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { campaignApproverMay, campaignViewWhere } from './campaign-scope.js';
import { tenantCampaignSettings } from './segment-preview.repository.js';

const jobData = JOB_CATALOGUE['campaign.notify'].data[1];
type CampaignNotifyKind = (typeof CAMPAIGN_PUSH_KINDS)[number];
const RECIPIENTS_MAX = 200;
const CANDIDATES_MAX = 2000;
const PAGE = 100;
const BELL_BATCH = 50;

/** Same transaction as the transition; the job id makes a retry or replay a no-op. */
export async function enqueueCampaignNotify(
  tx: Tx,
  campaignId: string,
  kind: CampaignNotifyKind,
  version: number,
  /** Retry key for a notice that may be skipped when it runs (ending): a fresh job per tick slot. */
  salt?: string,
) {
  const tenant = (
    await tx.execute<{ id: string }>(sql`SELECT current_setting('app.tenant_id') AS id`)
  ).rows[0]!;
  return enqueue(
    tx,
    {
      tenantId: tenant.id,
      type: 'campaign.notify',
      version: 1,
      data: { campaignId, kind, version },
    },
    undefined,
    {
      jobId: uuidv5(
        `${campaignId.toLowerCase()}/notify/${kind}/${version}${salt === undefined ? '' : `/${salt}`}`,
        uuidv5.URL,
      ),
    },
  );
}

type CampaignState = {
  id: string;
  branchId: string;
  createdBy: string | null;
  status: string;
  version: number;
  endsAtS: number | null;
};

/** S7-12: campaign_ending is sent once per ends_at; its "version" is ends_at in whole epoch seconds,
 * so job id and dedupe key follow ends_at (an extension makes a new mark) and not the row version. */
export const CAMPAIGN_ENDING_LEAD_MS = 3 * 24 * 60 * 60 * 1000;
/** True once any recipient got this ends_at's notice: the tick then stops queueing it. */
export async function endingNoticeSent(tx: Tx, campaignId: string, mark: number) {
  const { rows } = await tx.execute(sql`SELECT 1 FROM notifications
    WHERE ref_id = ${campaignId}::uuid AND kind = 'campaign_ending'
      AND dedupe_key = ${`campaign_ending:${campaignId}:${mark}`} LIMIT 1`);
  return rows.length > 0;
}
export const endingMark = (endsAtMs: number) => Math.floor(endsAtMs / 1000);

async function stillCurrent(tx: Tx, c: CampaignState, kind: CampaignNotifyKind, version: number) {
  if (kind === 'campaign_pending_approval') {
    return c.status === 'pending_approval' && c.version === version;
  }
  if (kind === 'campaign_auto_paused') return c.status === 'auto_paused';
  if (kind === 'campaign_ending') {
    if (c.status !== 'running' || c.endsAtS === null || c.endsAtS !== version) return false;
    const { rows } = await tx.execute(
      sql`SELECT 1 WHERE ${c.endsAtS}::float8 > extract(epoch FROM clock_timestamp())`,
    );
    return rows.length > 0;
  }
  if (kind === 'campaign_ended') return c.status === 'completed';
  if (c.status === 'draft') return false;
  const { rows } = await tx.execute(sql`SELECT 1 FROM campaign_status_history
    WHERE campaign_id = ${c.id}::uuid AND from_status = 'pending_approval'
      AND to_status IN ('scheduled','rejected','running') LIMIT 1`);
  return rows.length > 0;
}

async function recipients(tx: Tx, c: CampaignState, kind: CampaignNotifyKind) {
  const approvalRequired =
    kind === 'campaign_pending_approval'
      ? effectiveCampaignSettings(await tenantCampaignSettings(tx)).approvalRequired
      : false;
  const only = kind === 'campaign_decided' ? c.createdBy : undefined;
  if (kind === 'campaign_decided' && only === null) return [];
  const found: string[] = [];
  let after: string | null = null;
  for (let examined = 0; examined < CANDIDATES_MAX;) {
    const limit = Math.min(PAGE, CANDIDATES_MAX - examined);
    const { rows }: { rows: { id: string }[] } = await tx.execute<{ id: string }>(sql`
      SELECT u.id::text AS id FROM users u
      WHERE u.status = 'active'
        AND ${after === null ? sql`true` : sql`u.id > ${after}::uuid`}
        AND ${only === undefined ? sql`true` : sql`u.id = ${only}::uuid`}
      ORDER BY u.id LIMIT ${limit}`);
    for (const { id } of rows) {
      const loaded = await loadEffectivePermissions(tx, id);
      if (!loaded) continue;
      const p = loaded.effective;
      if (kind === 'campaign_pending_approval') {
        if (!campaignApproverMay(p, id, c, approvalRequired)) continue;
      } else {
        const visible = await tx.execute(
          sql`SELECT 1 FROM campaigns WHERE id = ${c.id}::uuid AND ${campaignViewWhere(p, id)}`,
        );
        if (!visible.rows.length) continue;
      }
      found.push(id);
      if (found.length === RECIPIENTS_MAX) return found;
    }
    if (rows.length < limit) break;
    examined += rows.length;
    after = rows[rows.length - 1]!.id;
  }
  return found;
}

async function notifyCampaign(
  tx: Tx,
  input: { campaignId: string; kind: CampaignNotifyKind; version: number },
) {
  const { campaignId, kind, version } = input;
  const { rows } = await tx.execute<CampaignState>(sql`
    SELECT id::text AS id, branch_id::text AS "branchId", created_by::text AS "createdBy",
      status, version, floor(extract(epoch FROM ends_at))::float8 AS "endsAtS"
    FROM campaigns WHERE id = ${campaignId}::uuid`);
  const campaign = rows[0];
  if (!campaign || !(await stillCurrent(tx, campaign, kind, version))) return;
  const dedupeKey = `${kind}:${campaignId}:${version}`;
  const notified: string[] = [];
  for (const userId of await recipients(tx, campaign, kind)) {
    const inserted = await tx.execute<{ id: string }>(sql`
      INSERT INTO notifications (id, tenant_id, user_id, kind, conversation_id, ref_id, dedupe_key)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${userId}::uuid, ${kind},
        NULL, ${campaignId}::uuid, ${dedupeKey})
      ON CONFLICT (tenant_id, user_id, dedupe_key) DO NOTHING RETURNING id::text AS id`);
    if (inserted.rows[0]) {
      await enqueueNotificationPush(tx, inserted.rows[0].id);
      notified.push(userId);
    }
  }
  for (let i = 0; i < notified.length; i += BELL_BATCH) {
    await writeChatEvent(tx, NOTIFICATIONS_CHANGED_EVENT, {
      userIds: notified.slice(i, i + BELL_BATCH),
    });
  }
}

const runner: JobRunner = {
  async run(data, job) {
    const input = jobData.parse(data) as {
      campaignId: string;
      kind: CampaignNotifyKind;
      version: number;
    };
    await job.inTenant((tx) => notifyCampaign(tx, input));
  },
};

export function createCampaignNotifyHandlers(): JobHandlers {
  return { 'campaign.notify': { 1: runner } };
}
