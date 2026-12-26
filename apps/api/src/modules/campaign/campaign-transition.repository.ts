// S6-08b; CLAUDE.md invariants 1, 6, 8. The only write of campaigns.status: CAS on version, history,
// outbox event and audit in the caller's withTenant transaction.
import type { CampaignStatus } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import { CAMPAIGN_PROJECTION, type CampaignRow, campaignRowOf } from './campaign.repository.js';
import { enqueueCampaignNotify } from './campaign-notify.js';

export type CampaignTransitionAudit =
  | {
      action:
        | 'campaign.submitted'
        | 'campaign.paused'
        | 'campaign.cancelled'
        | 'campaign.approved'
        | 'campaign.rejected';
    }
  | { action: 'campaign.resumed'; after: { from: 'paused' | 'auto_paused' } }
  | {
      action: 'campaign.stopped';
      after: { reason: 'error_rate' | 'completed' | 'channel_down' | 'tenant_suspended' };
    }
  | {
      action: 'campaign.config_changed';
      after: Partial<
        Record<
          | 'name'
          | 'template'
          | 'image'
          | 'audience'
          | 'audienceOptions'
          | 'startsAt'
          | 'trigger'
          | 'steps'
          | 'endsAt',
          'changed'
        >
      >;
    };

export interface CampaignTransitionInput {
  row: CampaignRow;
  to: CampaignStatus;
  version: number;
  actorUserId: string | null;
  reasonCode: string | null;
  /** Extra SET items of this transition (pause columns, new content…). */
  set: SQL[];
  /** null only for a system transition (actorUserId null): history and outbox, no audit row. */
  audit: CampaignTransitionAudit | null;
  context?: AuditContext | undefined;
}

const conflict = () => new AppException(409, 'VERSION_CONFLICT');

export async function applyCampaignTransition(
  tx: Tx,
  audit: AuditWriter | null,
  input: CampaignTransitionInput,
): Promise<CampaignRow> {
  const { row, to, version, actorUserId, reasonCode } = input;
  // A user's transition always writes its audit row (invariant 8); only the system may skip it.
  if ((audit === null || input.audit === null) && actorUserId !== null)
    throw new Error('audit required');
  // Before any status check, so the loser of a race always gets VERSION_CONFLICT.
  if (row.version !== version) throw conflict();
  const extra = input.set.length === 0 ? sql`` : sql`, ${sql.join(input.set, sql`, `)}`;
  const saved = await campaignRowOf(
    tx,
    sql`UPDATE campaigns SET status = ${to}, version = version + 1,
        updated_at = clock_timestamp()${extra}
      WHERE id = ${row.id}::uuid AND version = ${version} AND status = ${row.status}
      RETURNING ${CAMPAIGN_PROJECTION}`,
  );
  if (saved === undefined) throw conflict();
  await tx.execute(sql`INSERT INTO campaign_status_history (id, tenant_id, campaign_id, from_status,
      to_status, actor_user_id, reason_code)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${row.id}::uuid, ${row.status},
      ${to}, ${actorUserId}::uuid, ${reasonCode})`);
  const payload = { campaignId: row.id, from: row.status, to, reasonCode };
  await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
    VALUES (${uuidv5(`${row.id.toLowerCase()}/status/${saved.version}`, uuidv5.URL)}::uuid,
      current_setting('app.tenant_id')::uuid, 'campaign.status_changed', 1,
      ${JSON.stringify(payload)}::jsonb)
    ON CONFLICT DO NOTHING`);
  const notifyKind =
    to === 'pending_approval'
      ? 'campaign_pending_approval'
      : row.status === 'pending_approval' &&
          (to === 'scheduled' || to === 'rejected' || to === 'running')
        ? 'campaign_decided'
        : to === 'auto_paused'
          ? 'campaign_auto_paused'
          : to === 'completed' && row.kind !== 'broadcast'
            ? 'campaign_ended' // S7-12: a continuous campaign reached ends_at
            : undefined;
  if (notifyKind !== undefined) await enqueueCampaignNotify(tx, row.id, notifyKind, saved.version);
  if (audit === null || input.audit === null) return saved;
  const entry = {
    ...input.audit,
    actor: actorUserId === null ? { kind: 'system' } : { kind: 'user', id: actorUserId },
    objectId: row.id,
    ...(input.context === undefined ? {} : { context: input.context }),
  } as Parameters<AuditWriter['record']>[1];
  await audit.record(tx, entry);
  return saved;
}

/**
 * Cancel or audience change: recipients without a message (pending, or queued with their
 * campaign.send job still waiting, e.g. on the not-yet-friend quota) are skipped; a recipient whose
 * message exists is left as it is (it cannot be recalled; its job settles it). The send job locks
 * the recipient row FOR UPDATE, so it serializes with this UPDATE, and a job that then finds the
 * row no longer queued sends nothing (gone).
 */
export async function skipPendingRecipients(
  tx: Tx,
  campaignId: string,
  reasonCode: 'campaign_cancelled' | 'audience_changed',
): Promise<void> {
  await tx.execute(sql`UPDATE campaign_recipients SET status = 'skipped',
      reason_code = ${reasonCode}, decided_at = clock_timestamp(),
      updated_at = clock_timestamp()
    WHERE campaign_id = ${campaignId}::uuid
      AND (status = 'pending' OR (status = 'queued' AND message_id IS NULL))`);
}

/** Stops active continuous enrollments and their unsent recipients after the campaign row is locked. */
export async function stopActiveEnrollments(
  tx: Tx,
  campaignId: string,
  reason: 'campaign_ended' | 'campaign_cancelled',
): Promise<void> {
  await tx.execute(sql`UPDATE campaign_enrollments e SET status = 'stopped',
      stop_reason = ${reason}, ended_at = clock_timestamp(), version = e.version + 1,
      updated_at = clock_timestamp()
    FROM (SELECT id FROM campaign_enrollments WHERE campaign_id = ${campaignId}::uuid
        AND status = 'active' ORDER BY id FOR UPDATE) l
    WHERE e.id = l.id`);
  await tx.execute(sql`UPDATE campaign_recipients r SET status = 'skipped', reason_code = ${reason},
      decided_at = clock_timestamp(), updated_at = clock_timestamp()
    FROM (SELECT id FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid
        AND (status = 'pending' OR (status = 'queued' AND message_id IS NULL))
      ORDER BY id FOR UPDATE) l
    WHERE r.id = l.id`);
}
