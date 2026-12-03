// S3-15d1 (US-PUSH-03…05; brainstorm §3.6; invariants 1, 2, 7): the reads and writes of the
// business push runner. Pure functions over the caller's tenant transaction (job.inTenant, spa_app
// under RLS): explicit SQL, no transaction opened, nothing reported. user_sessions and
// conversations are not aliased, so LIVE and unassignedUserThread apply as written. Never message
// text.
import {
  effectivePushPrivacy,
  NOTIFICATION_SETTINGS_DEFAULTS,
  type NotificationSettings,
  notificationSettingsSchema,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import type { CampaignPushKind } from './push-payload.js';
import { unassignedUserThread } from '../chat/conversation-scope.js';
import { alertCountsForUser, type AlertCounts } from '../inventory/inventory-alerts.repository.js';
import { LIVE } from './push-subscriptions.repository.js';

const CANDIDATES_MAX = 5_000;
const uuids = (ids: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;

export interface DeliverableMessage {
  readonly conversationId: string;
  readonly sentAtMs: number;
  readonly name: string | null;
  /** The thread is in its branch's unassigned queue right now. */
  readonly queue: boolean;
}

/** A live-pushable customer message: inbound, from the customer, not recalled, of a 1-1 thread, and
 * at most `maxAgeS` old (the age gate also prunes the `messages` partitions). */
export async function findDeliverableMessage(
  tx: Tx,
  messageId: string,
  maxAgeS: number,
): Promise<DeliverableMessage | undefined> {
  const r = await tx.execute(sql`SELECT m.conversation_id AS "conversationId",
      (extract(epoch FROM m.sent_at) * 1000)::float8 AS "sentAtMs",
      customers.display_name AS name, ${unassignedUserThread} AS queue
    FROM messages m
    JOIN conversations ON conversations.id = m.conversation_id
      AND conversations.tenant_id = m.tenant_id
    LEFT JOIN customers ON customers.id = conversations.customer_id
      AND customers.tenant_id = conversations.tenant_id
    WHERE m.id = ${messageId} AND m.sent_at >= now() - make_interval(secs => ${maxAgeS})
      AND m.direction = 'inbound' AND m.origin = 'customer' AND m.recalled_at IS NULL
      AND conversations.thread_type = 'user'`);
  const row = r.rows[0] as
    | { conversationId: string; sentAtMs: number | string; name: string | null; queue: boolean }
    | undefined;
  return row === undefined ? undefined : { ...row, sentAtMs: Number(row.sentAtMs) };
}

/** The tenant's lock-screen privacy (missing or malformed: on). */
export async function tenantPushPrivacy(tx: Tx): Promise<boolean> {
  const r = await tx.execute(sql`SELECT settings FROM tenants
    WHERE id = current_setting('app.tenant_id')::uuid`);
  return effectivePushPrivacy((r.rows[0] as { settings?: unknown } | undefined)?.settings);
}

/** userId → session ids holding a push device, active users only (liveRecipients does the rest). */
export async function subscriptionCandidates(
  tx: Tx,
  onlyUserIds?: readonly string[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (onlyUserIds !== undefined && onlyUserIds.length === 0) return out;
  const only =
    onlyUserIds === undefined ? sql`` : sql`WHERE p.user_id = ANY(${uuids(onlyUserIds)})`;
  const r = await tx.execute(sql`SELECT p.user_id AS "userId", p.session_id AS "sessionId"
    FROM push_subscriptions p JOIN users u
      ON u.id = p.user_id AND u.tenant_id = p.tenant_id AND u.status = 'active'
    ${only} LIMIT ${CANDIDATES_MAX}`);
  for (const { userId, sessionId } of r.rows as { userId: string; sessionId: string }[]) {
    const sessions = out.get(userId) ?? new Set<string>();
    out.set(userId, sessions.add(sessionId));
  }
  return out;
}

/** Each user's settings (the defaults when unset; a row that does not parse: push off). */
export async function notificationSettingsOf(
  tx: Tx,
  userIds: readonly string[],
): Promise<Map<string, NotificationSettings>> {
  const out = new Map<string, NotificationSettings>(
    userIds.map((id) => [id, NOTIFICATION_SETTINGS_DEFAULTS]),
  );
  if (userIds.length === 0) return out;
  const r = await tx.execute(sql`SELECT user_id AS "userId", push_enabled AS "pushEnabled",
      kinds_disabled AS "kindsDisabled", quiet_enabled AS "quietEnabled",
      to_char(quiet_start, 'HH24:MI') AS "quietStart", to_char(quiet_end, 'HH24:MI') AS "quietEnd"
    FROM user_notification_settings WHERE user_id = ANY(${uuids(userIds)})`);
  for (const { userId, ...row } of r.rows as ({ userId: string } & Record<string, unknown>)[]) {
    const parsed = notificationSettingsSchema.safeParse(row);
    const off = { ...NOTIFICATION_SETTINGS_DEFAULTS, pushEnabled: false };
    out.set(userId, parsed.success ? parsed.data : off);
  }
  return out;
}

export interface DeliverySubscription {
  readonly id: string;
  readonly userId: string;
  readonly endpointEnc: Buffer;
  readonly p256dhEnc: Buffer;
  readonly authEnc: Buffer;
  /** updated_at as text: compared back exactly by deleteIfUnchanged. */
  readonly updatedAt: string;
}

/** The devices of exactly these (user, session) pairs whose session is still live. */
export async function liveSubscriptionsOf(
  tx: Tx,
  recipients: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<DeliverySubscription[]> {
  const pairs = [...recipients].flatMap(([userId, sids]) =>
    [...sids].map((sid) => ({ userId, sid })),
  );
  if (pairs.length === 0) return [];
  const users = uuids(pairs.map((p) => p.userId));
  const sessions = uuids(pairs.map((p) => p.sid));
  const r = await tx.execute(sql`SELECT p.id, p.user_id AS "userId",
      p.endpoint_enc AS "endpointEnc", p.p256dh_enc AS "p256dhEnc", p.auth_enc AS "authEnc",
      p.updated_at::text AS "updatedAt"
    FROM push_subscriptions p JOIN user_sessions
      ON user_sessions.id = p.session_id AND user_sessions.tenant_id = p.tenant_id
    WHERE (p.user_id, p.session_id) IN (SELECT x.u, x.s
        FROM unnest(${users}, ${sessions}) AS x(u, s))
      AND user_sessions.user_id = p.user_id AND ${LIVE}`);
  return r.rows as unknown as DeliverySubscription[];
}

/** 404/410: drops the device unless it was registered again meanwhile (updated_at moved). */
export async function deleteIfUnchanged(tx: Tx, id: string, updatedAt: string): Promise<boolean> {
  const r = await tx.execute(sql`DELETE FROM push_subscriptions
    WHERE id = ${id} AND updated_at = ${updatedAt}::timestamptz RETURNING id`);
  return r.rows.length === 1;
}

// S3-15e1 (US-PUSH-03,05,06; brainstorm §3.8; invariants 1, 2, 7): the job tenant's row,
// Age, unread state, user thread and current assignment checked in SQL (brainstorm §3.8;
// invariant 2). Only ids, kind, time and customer name; never read the note body.
export type DeliverableNotification = {
  readonly userId: string;
  readonly kind: 'mention' | 'assigned' | 'queue' | 'sla';
  readonly conversationId: string;
  readonly refId: string | null;
  readonly createdAt: Date | string;
  readonly name: string | null;
};

export async function findDeliverableNotification(
  tx: Tx,
  notificationId: string,
  maxAgeS: number,
): Promise<DeliverableNotification | undefined> {
  const { rows } = await tx.execute<DeliverableNotification>(sql`SELECT
      n.user_id AS "userId", n.kind, n.conversation_id AS "conversationId",
      n.ref_id AS "refId", n.created_at AS "createdAt", customers.display_name AS name
    FROM notifications n
    JOIN conversations ON conversations.id = n.conversation_id
      AND conversations.tenant_id = n.tenant_id
    LEFT JOIN customers ON customers.id = conversations.customer_id
      AND customers.tenant_id = conversations.tenant_id
    WHERE n.id = ${notificationId} AND n.created_at >= now() - make_interval(secs => ${maxAgeS})
      AND n.conversation_id IS NOT NULL AND n.kind IN ('mention', 'assigned', 'queue', 'sla')
      AND conversations.thread_type = 'user' AND n.read_at IS NULL
      AND (n.kind <> 'assigned' OR EXISTS (SELECT 1 FROM customer_assignees ca
        WHERE ca.tenant_id = n.tenant_id AND ca.customer_id = conversations.customer_id
          AND ca.user_id = n.user_id))`);
  return rows[0];
}

export type DeliverableAppointmentNotification = {
  readonly userId: string;
  readonly kind:
    | 'appointment_pending'
    | 'appointment_pending_overdue'
    | 'appointment_assigned'
    | 'appointment_proposal_failed';
  readonly appointmentId: string;
  readonly createdAt: Date | string;
  readonly name: string | null;
};

export async function findDeliverableAppointmentNotification(
  tx: Tx,
  notificationId: string,
  maxAgeS: number,
): Promise<DeliverableAppointmentNotification | undefined> {
  const { rows } = await tx.execute<DeliverableAppointmentNotification>(sql`SELECT
      n.user_id AS "userId", n.kind, n.ref_id AS "appointmentId",
      n.created_at AS "createdAt",
      COALESCE((SELECT COALESCE(kept.full_name, kept.display_name) FROM customers kept
          WHERE kept.tenant_id = a.tenant_id AND kept.id = (SELECT merged.merged_into_id
            FROM customers merged WHERE merged.tenant_id = a.tenant_id
              AND merged.id = a.customer_id)),
        customers.full_name, customers.display_name) AS name
    FROM notifications n
    JOIN appointments a ON a.id = n.ref_id AND a.tenant_id = n.tenant_id
    LEFT JOIN customers ON customers.id = a.customer_id AND customers.tenant_id = a.tenant_id
    WHERE n.id = ${notificationId} AND n.created_at >= now() - make_interval(secs => ${maxAgeS})
      AND n.read_at IS NULL AND n.conversation_id IS NULL AND n.ref_id IS NOT NULL
      AND n.kind IN ('appointment_pending', 'appointment_pending_overdue',
        'appointment_assigned', 'appointment_proposal_failed')
      AND ((n.kind IN ('appointment_pending', 'appointment_pending_overdue')
        AND a.status = 'pending'
        AND (n.kind <> 'appointment_pending_overdue' OR clock_timestamp() < a.starts_at))
        OR (n.kind = 'appointment_assigned'
          AND a.status IN ('confirmed', 'checked_in', 'in_progress')
          AND a.performer_user_id = n.user_id)
        OR (n.kind = 'appointment_proposal_failed' AND a.status = 'proposed'))`);
  return rows[0];
}

export type DeliverableScheduleNotification = {
  readonly userId: string;
  readonly kind:
    'time_off_requested' | 'time_off_decided' | 'shift_changed' | 'appointments_affected';
  readonly refId: string;
  readonly createdAt: Date | string;
};

/** Shift and time-off notifications: age, unread state, the request's pending/decided state, or an
 * active branch. Audience scope is checked later, at send time (scheduleVisible). */
export async function findDeliverableScheduleNotification(
  tx: Tx,
  notificationId: string,
  maxAgeS: number,
): Promise<DeliverableScheduleNotification | undefined> {
  const { rows } = await tx.execute<DeliverableScheduleNotification>(sql`SELECT
      n.user_id AS "userId", n.kind, n.ref_id AS "refId", n.created_at AS "createdAt"
    FROM notifications n
    WHERE n.id = ${notificationId} AND n.created_at >= now() - make_interval(secs => ${maxAgeS})
      AND n.read_at IS NULL AND n.conversation_id IS NULL AND n.ref_id IS NOT NULL
      AND n.kind IN ('time_off_requested', 'time_off_decided', 'shift_changed',
        'appointments_affected')
      AND ((n.kind = 'time_off_requested' AND EXISTS (SELECT 1 FROM time_off_requests t
          WHERE t.tenant_id = n.tenant_id AND t.id = n.ref_id AND t.status = 'pending'))
        OR (n.kind = 'time_off_decided' AND EXISTS (SELECT 1 FROM time_off_requests t
          WHERE t.tenant_id = n.tenant_id AND t.id = n.ref_id AND t.user_id = n.user_id
            AND t.status IN ('approved', 'rejected')))
        OR (n.kind IN ('shift_changed', 'appointments_affected') AND EXISTS (
          SELECT 1 FROM branches b WHERE b.tenant_id = n.tenant_id AND b.id = n.ref_id
            AND b.status = 'active')))`);
  return rows[0];
}

export type DeliverableCampaignNotification = {
  readonly userId: string;
  readonly kind: CampaignPushKind;
  readonly campaignId: string;
  readonly createdAt: Date | string;
  readonly branchId: string;
  readonly createdBy: string | null;
};

/** Campaign notifications: age, unread state and the campaign's state for the kind. Selects no
 * name. Audience scope is checked later, at send time (campaignVisible). */
export async function findDeliverableCampaignNotification(
  tx: Tx,
  notificationId: string,
  maxAgeS: number,
): Promise<DeliverableCampaignNotification | undefined> {
  const { rows } = await tx.execute<DeliverableCampaignNotification>(sql`SELECT
      n.user_id AS "userId", n.kind, n.ref_id AS "campaignId", n.created_at AS "createdAt",
      c.branch_id AS "branchId", c.created_by AS "createdBy"
    FROM notifications n
    JOIN campaigns c ON c.tenant_id = n.tenant_id AND c.id = n.ref_id
    WHERE n.id = ${notificationId} AND n.created_at >= now() - make_interval(secs => ${maxAgeS})
      AND n.read_at IS NULL AND n.conversation_id IS NULL AND n.ref_id IS NOT NULL
      AND n.kind IN ('campaign_pending_approval', 'campaign_decided', 'campaign_auto_paused',
        'campaign_ending', 'campaign_ended')
      AND ((n.kind = 'campaign_pending_approval' AND c.status = 'pending_approval')
        OR (n.kind = 'campaign_auto_paused' AND c.status = 'auto_paused')
        OR (n.kind = 'campaign_ending' AND c.status = 'running' AND c.ends_at IS NOT NULL
          AND c.ends_at > now())
        OR (n.kind = 'campaign_ended' AND c.status = 'completed')
        OR (n.kind = 'campaign_decided' AND c.created_by = n.user_id AND EXISTS (
          SELECT 1 FROM campaign_status_history h
          WHERE h.tenant_id = n.tenant_id AND h.campaign_id = c.id
            AND h.from_status = 'pending_approval' AND h.to_status IN ('scheduled', 'rejected', 'running'))))`);
  return rows[0];
}

export type DeliverableInventoryNotification = {
  readonly id: string;
  readonly userId: string;
  readonly kind: 'inventory_alert';
  readonly createdAt: Date | string;
  readonly counts: AlertCounts;
};

/** Unread, recent inventory rows for active users with current manage scope and alerts. No names. */
export async function findDeliverableInventoryNotification(
  tx: Tx,
  notificationId: string,
  maxAgeS: number,
): Promise<DeliverableInventoryNotification | undefined> {
  const { rows } = await tx.execute<{ userId: string; createdAt: Date | string }>(sql`SELECT
      n.user_id AS "userId", n.created_at AS "createdAt"
    FROM notifications n
    JOIN users u ON u.tenant_id = n.tenant_id AND u.id = n.user_id AND u.status = 'active'
    WHERE n.id = ${notificationId}::uuid AND n.kind = 'inventory_alert' AND n.read_at IS NULL
      AND n.conversation_id IS NULL AND n.ref_id IS NULL
      AND n.created_at >= now() - make_interval(secs => ${maxAgeS})`);
  const row = rows[0];
  if (row === undefined) return undefined;
  const counts = await alertCountsForUser(tx, row.userId);
  return counts === undefined
    ? undefined
    : { id: notificationId, ...row, kind: 'inventory_alert', counts };
}
