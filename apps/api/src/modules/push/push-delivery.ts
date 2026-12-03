// S3-15d1 (US-PUSH-03…07; brainstorm §3.6, §3.2, §3.5; invariants 1, 2, 7, 10): the push.deliver
// runner (a JobRunner: short inTenant transactions, the send outside any). Order: kill switch →
// message (age gate in SQL) → recipients = liveRecipients + conversationVisible at send time (the
// API's own scope, no logic here) → personal settings, quiet hours, presence, age again → one Lua
// claim per user (cooldown + cap) → send to `ok` users only. A Redis error of a claim stops the
// claims: the users already claimed are still sent to, then the error is rethrown (fail closed for
// the rest: BullMQ retries them, the age gate stops stale ones; the users sent to meet their
// cooldown, so a retry never sends twice). Sending never throws. Endpoint and keys are decrypted
// here only, wiped after the send, never reported; the payload comes from push-payload.ts (no
// message text is ever read).
import {
  APPOINTMENT_PUSH_KINDS,
  CAMPAIGN_PUSH_KINDS,
  effectiveCampaignSettings,
  inQuietHours,
  INVENTORY_PUSH_KINDS,
  scopeOf,
  SHIFT_PUSH_KINDS,
  type EffectivePermissions,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { ApiConfig, ApiPushConfig } from '../../platform/config/config.module.js';
import type { CryptoService } from '../../platform/crypto/crypto.service.js';
import type { Sensitive } from '../../platform/crypto/sensitive.js';
import type { Tx } from '../../platform/db/index.js';
import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { openConversations } from '../realtime/presence.js';
import { conversationVisible, liveRecipients, type RecipientDeps } from '../realtime/recipients.js';
import * as repo from './push-delivery.repository.js';
import { claimPush, type PushMetric, pushGroupOf, recordPushMetric } from './push-limits.js';
import {
  buildAppointmentPayload,
  buildCampaignPayload,
  buildInventoryPayload,
  buildNotificationPayload,
  buildSchedulePayload,
  type AppointmentPushKind,
  type CampaignPushKind,
  type InventoryPushKind,
  type NotificationPushKind,
  type ShiftPushKind,
} from './push-payload.js';
import { campaignApproverMay, campaignViewWhere } from '../campaign/campaign-scope.js';
import { tenantCampaignSettings } from '../campaign/segment-preview.repository.js';
import { alertCountsForUser, type AlertCounts } from '../inventory/inventory-alerts.repository.js';
import { shiftBranchCovered, timeOffAccess } from '../shift/shift-scope.js';
import { appointmentScopeWhere } from '../booking/appointment-scope.js';
import { customerScopeWhere } from '../customer/customer-scope.js';
import { recordTestResult } from './push-subscriptions.repository.js';
import {
  PUSH_SEND_TIMEOUT_MS,
  PUSH_TTL_S,
  type PushTransport,
  webPushTransport,
} from './push-transport.js';

/** A customer message older than this is never pushed (checked in SQL and before the claim). */
export const PUSH_MAX_AGE_S = 120;
export const PUSH_SEND_CONCURRENCY = 8;

/** RecipientDeps: the permissions service and the app log sink liveRecipients takes. */
export interface PushDeliveryDeps extends RecipientDeps {
  readonly config: Pick<ApiConfig, 'push' | 'pushDelivery'>;
  readonly crypto: Pick<CryptoService, 'decrypt'>;
  readonly redis: Redis;
  /** Injection points (tests); default webPushTransport and the wall clock. */
  readonly transport?: PushTransport;
  readonly now?: () => Date;
}

export type PushJob = Parameters<JobRunner['run']>[1];
const APPROVAL_PUSH_KINDS: readonly AppointmentPushKind[] = [
  'appointment_pending',
  'appointment_pending_overdue',
  'appointment_proposal_failed',
];

const appointmentVisible =
  (appointmentId: string, kind: AppointmentPushKind) =>
  async (tx: Tx, userId: string, effective: EffectivePermissions): Promise<boolean> => {
    const view = scopeOf(effective, 'appointment.view');
    if (!view) return false;
    const approve = APPROVAL_PUSH_KINDS.includes(kind)
      ? scopeOf(effective, 'appointment.approve')
      : undefined;
    if (APPROVAL_PUSH_KINDS.includes(kind) && !approve) return false;
    const result = await tx.execute(sql`SELECT 1 FROM appointments a
      WHERE a.id = ${appointmentId}::uuid
        AND ${appointmentScopeWhere({ userId, scope: view })}
        ${approve ? sql`AND ${appointmentScopeWhere({ userId, scope: approve })}` : sql``}`);
    return result.rows.length === 1;
  };

/** The DTO's `canViewCustomer` rule (invariant 2): customer.view, merged-into customer, same scope
 * semantics as appointment.repository's customerVisible. Only asked when privacy is off. */
const customerVisibleTo =
  (appointmentId: string) =>
  async (tx: Tx, userId: string, effective: EffectivePermissions): Promise<boolean> => {
    const view = scopeOf(effective, 'customer.view');
    if (!view) return false;
    const result = await tx.execute(sql`SELECT 1 FROM appointments a
      JOIN customers ON customers.tenant_id = a.tenant_id
        AND customers.id = COALESCE((SELECT merged.merged_into_id FROM customers merged
          WHERE merged.tenant_id = a.tenant_id AND merged.id = a.customer_id), a.customer_id)
      WHERE a.id = ${appointmentId}::uuid AND ${customerScopeWhere({ userId, view, phone: undefined })}`);
    return result.rows.length === 1;
  };

/** Audience of a campaign push, re-checked at send time (invariant 2): the view scope of now; the
 * approval kind also needs the approver rule, the decision kind is the creator's alone. */
const campaignVisible =
  (row: repo.DeliverableCampaignNotification, approvalRequired: boolean) =>
  async (tx: Tx, userId: string, effective: EffectivePermissions): Promise<boolean> => {
    const visible = await tx.execute(
      sql`SELECT 1 FROM campaigns WHERE id = ${row.campaignId}::uuid AND ${campaignViewWhere(effective, userId)}`,
    );
    if (visible.rows.length === 0) return false;
    if (row.kind === 'campaign_pending_approval')
      return campaignApproverMay(effective, userId, row, approvalRequired);
    if (row.kind === 'campaign_decided')
      return row.createdBy !== null && row.createdBy.toLowerCase() === userId.toLowerCase();
    return true;
  };

const inventoryVisible = async (tx: Tx, userId: string): Promise<boolean> =>
  (await alertCountsForUser(tx, userId)) !== undefined;

/** Audience of a shift or time-off push, re-checked at send time (invariant 2). */
const scheduleVisible =
  (kind: ShiftPushKind, refId: string) =>
  async (tx: Tx, userId: string, effective: EffectivePermissions): Promise<boolean> => {
    if (kind === 'shift_changed')
      return shiftBranchCovered(tx, userId, effective, refId, 'shift.view');
    if (kind === 'appointments_affected') {
      const lower = refId.toLowerCase();
      const covers = (scope: ReturnType<typeof scopeOf>) =>
        scope !== undefined &&
        (scope.all || scope.branchIds.some((id) => id.toLowerCase() === lower));
      return (
        covers(scopeOf(effective, 'appointment.view')) &&
        covers(scopeOf(effective, 'appointment.approve'))
      );
    }
    const result = await tx.execute<{ branchId: string; userId: string; requestedBy: string }>(
      sql`SELECT branch_id AS "branchId", user_id AS "userId", requested_by AS "requestedBy"
        FROM time_off_requests WHERE id = ${refId}::uuid`,
    );
    const request = result.rows[0];
    if (request === undefined) return false;
    const access = await timeOffAccess(tx, userId, effective, request.branchId);
    return kind === 'time_off_requested'
      ? access.manage && userId !== request.requestedBy
      : request.userId === userId && (access.register || access.manage);
  };

const isScheduleTarget = (
  target: PushTarget,
): target is Extract<PushTarget, { scheduleId: string }> => 'scheduleId' in target;
const isCampaignTarget = (
  target: PushTarget,
): target is Extract<PushTarget, { campaignId: string }> => 'campaignId' in target;
const isInventoryTarget = (
  target: PushTarget,
): target is Extract<PushTarget, { inventoryId: string }> => 'inventoryId' in target;
const isAppointmentTarget = (
  target: PushTarget,
): target is Extract<PushTarget, { appointmentId: string }> => 'appointmentId' in target;
const SCHEDULE_TOPIC_CODE: Readonly<Record<ShiftPushKind, string>> = {
  time_off_requested: 'tr',
  time_off_decided: 'td',
  shift_changed: 'sc',
  appointments_affected: 'af',
};
const CAMPAIGN_TOPIC_CODE: Readonly<Record<CampaignPushKind, string>> = {
  campaign_pending_approval: 'cp',
  campaign_decided: 'cd',
  campaign_auto_paused: 'ca',
  campaign_ending: 'ce',
  campaign_ended: 'cn',
};
/** Web Push topic (<= 32 base64url-safe chars). Schedule targets: kind code + 30 hex of the id,
 * so two kinds about one branch do not replace each other at the push service. */
export const topicOf = (target: PushTarget): string => {
  const id = destinationOf(target).replaceAll('-', '');
  return isScheduleTarget(target)
    ? `${SCHEDULE_TOPIC_CODE[target.kind]}${id.slice(0, 30)}`
    : isCampaignTarget(target)
      ? `${CAMPAIGN_TOPIC_CODE[target.kind]}${id.slice(0, 30)}`
      : isInventoryTarget(target)
        ? `iv${id.slice(0, 30)}`
        : id;
};
const destinationOf = (target: PushTarget): string =>
  isScheduleTarget(target)
    ? target.scheduleId
    : isCampaignTarget(target)
      ? target.campaignId
      : isInventoryTarget(target)
        ? target.inventoryId
        : isAppointmentTarget(target)
          ? target.appointmentId
          : target.conversationId;

/** One push of one conversation to its recipients (push.notify of S3-15e1 reuses it). */
export type PushTarget =
  | {
      readonly kind: NotificationPushKind;
      readonly conversationId: string;
      readonly ref?: string;
      readonly sentAtMs: number;
      readonly name: string | null;
      readonly privacy: boolean;
      /** userId → its live session ids (liveRecipients' answer). */
      readonly recipients: ReadonlyMap<string, ReadonlySet<string>>;
    }
  | {
      readonly kind: ShiftPushKind;
      readonly scheduleId: string;
      readonly sentAtMs: number;
      readonly privacy: boolean;
      readonly recipients: ReadonlyMap<string, ReadonlySet<string>>;
    }
  | {
      readonly kind: CampaignPushKind;
      readonly campaignId: string;
      readonly sentAtMs: number;
      readonly privacy: boolean;
      readonly recipients: ReadonlyMap<string, ReadonlySet<string>>;
    }
  | {
      readonly kind: InventoryPushKind;
      readonly inventoryId: string;
      readonly counts: AlertCounts;
      readonly sentAtMs: number;
      readonly privacy: boolean;
      readonly recipients: ReadonlyMap<string, ReadonlySet<string>>;
    }
  | {
      readonly kind: AppointmentPushKind;
      readonly appointmentId: string;
      readonly sentAtMs: number;
      readonly name: string | null;
      readonly privacy: boolean;
      readonly recipients: ReadonlyMap<string, ReadonlySet<string>>;
      /** Privacy off only: users whose customer.view covers the customer. Absent = no name. */
      readonly nameRecipients?: ReadonlyMap<string, ReadonlySet<string>>;
    };

type Outcome = 'sent' | 'gone' | 'failed';
interface Opened {
  readonly row: repo.DeliverySubscription;
  readonly endpoint: Sensitive<Buffer>;
  readonly p256dh: Sensitive<Buffer>;
  readonly auth: Sensitive<Buffer>;
}

export function createPushDeliveryHandlers(deps: PushDeliveryDeps): JobHandlers {
  const runner: JobRunner = {
    async run(data, job) {
      const { push, pushDelivery } = deps.config;
      if (!pushDelivery.enabled || pushDelivery.userCap === 0 || push === undefined) return;
      const messageId = String(data.messageId);
      const found = await job.inTenant(async (tx) => {
        const row = await repo.findDeliverableMessage(tx, messageId, PUSH_MAX_AGE_S);
        if (row === undefined) return undefined;
        const privacy = await repo.tenantPushPrivacy(tx);
        return { row, privacy, candidates: await repo.subscriptionCandidates(tx) };
      });
      if (found === undefined || found.candidates.size === 0) return;
      const { row, privacy, candidates } = found;
      const { recipients } = await liveRecipients(deps, job.tenantId, candidates, async () => [
        { visible: conversationVisible(row.conversationId) },
      ]);
      const conversationMessage = row;
      await deliverToRecipients(deps, job, {
        kind: conversationMessage.queue ? 'queue' : 'message',
        conversationId: conversationMessage.conversationId,
        sentAtMs: conversationMessage.sentAtMs,
        name: conversationMessage.name,
        privacy,
        recipients: recipients[0] ?? new Map(),
      });
    },
  };
  // S3-15e1 (US-PUSH-03,05,06; brainstorm §3.8; invariants 1, 2, 7): only the row's
  // own user, still visible at send time; reuse settings, presence, age, claims and privacy.
  const notify: JobRunner = {
    async run(data, job) {
      const { push, pushDelivery } = deps.config;
      if (!pushDelivery.enabled || pushDelivery.userCap === 0 || push === undefined) return;
      const found = await job.inTenant(async (tx) => {
        const notificationId = String(data.notificationId);
        const kindResult = await tx.execute<{ kind: string }>(sql`SELECT kind FROM notifications
          WHERE id = ${notificationId}::uuid`);
        const appointmentKind = APPOINTMENT_PUSH_KINDS.some(
          (kind) => kind === kindResult.rows[0]?.kind,
        );
        const scheduleKind = SHIFT_PUSH_KINDS.some((kind) => kind === kindResult.rows[0]?.kind);
        const campaignKind = CAMPAIGN_PUSH_KINDS.some((kind) => kind === kindResult.rows[0]?.kind);
        const inventoryKind = INVENTORY_PUSH_KINDS.some(
          (kind) => kind === kindResult.rows[0]?.kind,
        );
        const deliveryRow = inventoryKind
          ? await repo.findDeliverableInventoryNotification(tx, notificationId, PUSH_MAX_AGE_S)
          : campaignKind
            ? await repo.findDeliverableCampaignNotification(tx, notificationId, PUSH_MAX_AGE_S)
            : scheduleKind
              ? await repo.findDeliverableScheduleNotification(tx, notificationId, PUSH_MAX_AGE_S)
              : appointmentKind
                ? await repo.findDeliverableAppointmentNotification(
                    tx,
                    notificationId,
                    PUSH_MAX_AGE_S,
                  )
                : await repo.findDeliverableNotification(tx, notificationId, PUSH_MAX_AGE_S);
        if (deliveryRow === undefined) return undefined;
        const privacy = await repo.tenantPushPrivacy(tx);
        const approvalRequired =
          deliveryRow.kind === 'campaign_pending_approval'
            ? effectiveCampaignSettings(await tenantCampaignSettings(tx)).approvalRequired
            : false;
        return {
          row: deliveryRow,
          privacy,
          approvalRequired,
          candidates: await repo.subscriptionCandidates(tx, [deliveryRow.userId]),
        };
      });
      if (found === undefined || found.candidates.size === 0) return;
      const { row, privacy, candidates, approvalRequired } = found;
      if ('counts' in row) {
        const { recipients } = await liveRecipients(deps, job.tenantId, candidates, async () => [
          { visible: inventoryVisible },
        ]);
        await deliverToRecipients(deps, job, {
          kind: row.kind,
          inventoryId: row.id,
          counts: row.counts,
          sentAtMs: new Date(row.createdAt).getTime(),
          privacy,
          recipients: recipients[0] ?? new Map(),
        });
        return;
      }
      if ('campaignId' in row) {
        const { recipients } = await liveRecipients(deps, job.tenantId, candidates, async () => [
          { visible: campaignVisible(row, approvalRequired) },
        ]);
        await deliverToRecipients(deps, job, {
          kind: row.kind,
          campaignId: row.campaignId,
          sentAtMs: new Date(row.createdAt).getTime(),
          privacy,
          recipients: recipients[0] ?? new Map(),
        });
        return;
      }
      if (!('conversationId' in row) && !('appointmentId' in row)) {
        const schedule = row;
        const { recipients } = await liveRecipients(deps, job.tenantId, candidates, async () => [
          { visible: scheduleVisible(schedule.kind, schedule.refId) },
        ]);
        await deliverToRecipients(deps, job, {
          kind: schedule.kind,
          scheduleId: schedule.refId,
          sentAtMs: new Date(schedule.createdAt).getTime(),
          privacy,
          recipients: recipients[0] ?? new Map(),
        });
        return;
      }
      if ('appointmentId' in row) {
        // Privacy off: the name goes only to users the appointment DTO would welcome (customer.view
        // covering this customer); appointmentVisible alone proves appointment.view, not that.
        const audiences = privacy
          ? [{ visible: appointmentVisible(row.appointmentId, row.kind) }]
          : [
              { visible: appointmentVisible(row.appointmentId, row.kind) },
              { visible: customerVisibleTo(row.appointmentId) },
            ];
        const { recipients } = await liveRecipients(
          deps,
          job.tenantId,
          candidates,
          async () => audiences,
        );
        await deliverToRecipients(deps, job, {
          kind: row.kind,
          appointmentId: row.appointmentId,
          sentAtMs: new Date(row.createdAt).getTime(),
          name: row.name,
          privacy,
          recipients: recipients[0] ?? new Map(),
          ...(privacy ? {} : { nameRecipients: recipients[1] ?? new Map() }),
        });
        return;
      }
      const { recipients } = await liveRecipients(deps, job.tenantId, candidates, async () => [
        { visible: conversationVisible(row.conversationId) },
      ]);
      await deliverToRecipients(deps, job, {
        kind: row.kind,
        conversationId: row.conversationId,
        ...(row.kind === 'mention' && row.refId !== null ? { ref: row.refId } : {}),
        sentAtMs: new Date(row.createdAt).getTime(),
        name: row.name,
        privacy,
        recipients: recipients[0] ?? new Map(),
      });
    },
  };
  return {
    'push.deliver': { 1: runner },
    'push.notify': { 1: notify },
  };
}

/** Counters are best effort: a metric failure never changes a delivery. */
async function count(deps: PushDeliveryDeps, tenantId: string, field: PushMetric, by = 1) {
  if (by < 1) return;
  try {
    await recordPushMetric(deps.redis, tenantId, field, (deps.now ?? (() => new Date()))(), by);
  } catch {
    /* swallowed on purpose */
  }
}

export async function deliverToRecipients(
  deps: PushDeliveryDeps,
  job: PushJob,
  target: PushTarget,
): Promise<void> {
  const push = deps.config.push;
  const now = deps.now ?? (() => new Date());
  if (push === undefined || target.recipients.size === 0) return;
  const users = [...target.recipients.keys()];
  const settings = await job.inTenant((tx) => repo.notificationSettingsOf(tx, users));
  const at = now();
  const wanted = users.filter((userId) => {
    const s = settings.get(userId);
    return (
      s !== undefined &&
      s.pushEnabled &&
      (isAppointmentTarget(target) || !s.kindsDisabled.includes(target.kind)) &&
      !inQuietHours(s, at)
    );
  });
  if (wanted.length === 0) return;
  const destinationId = destinationOf(target);
  const open =
    isAppointmentTarget(target) ||
    isScheduleTarget(target) ||
    isCampaignTarget(target) ||
    isInventoryTarget(target)
      ? new Map<string, Set<string>>()
      : await openConversations(deps.redis, job.tenantId, wanted, at.getTime());
  const away = wanted.filter((userId) => !open.get(userId)?.has(destinationId));
  if (away.length === 0 || now().getTime() - target.sentAtMs > PUSH_MAX_AGE_S * 1000) return;
  const claimed = new Map<string, ReadonlySet<string>>();
  let claimError: { readonly error: unknown } | undefined;
  for (const userId of away) {
    const group = pushGroupOf(target.kind);
    let claim: Awaited<ReturnType<typeof claimPush>>;
    try {
      claim = await claimPush(
        deps.redis,
        { tenantId: job.tenantId, userId, conversationId: destinationId, group },
        deps.config.pushDelivery,
      );
    } catch (error) {
      claimError = { error }; // fail closed for this user and the rest: rethrown below
      break;
    }
    if (claim === 'ok') claimed.set(userId, target.recipients.get(userId)!);
    else {
      const skipped = claim === 'cooldown' ? 'skipped_cooldown' : 'skipped_cap';
      await count(deps, job.tenantId, skipped);
    }
  }
  if (claimed.size > 0) {
    try {
      await sendClaimed(deps, push, job, target, claimed);
    } catch {
      await count(deps, job.tenantId, 'failed'); // never rethrown: a retry would send twice
    }
  }
  // After the claimed users were sent to: the retry claims the others (the sent ones are in
  // cooldown), so nobody claimed is dropped and nobody gets the push twice.
  if (claimError !== undefined) throw claimError.error;
}

async function sendClaimed(
  deps: PushDeliveryDeps,
  push: ApiPushConfig,
  job: PushJob,
  target: PushTarget,
  claimed: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  const outcomes = new Map<string, Outcome>();
  const devices = await job.inTenant(async (tx) => {
    const opened: Opened[] = [];
    for (const row of await repo.liveSubscriptionsOf(tx, claimed)) {
      const open = (column: string, value: Buffer) =>
        deps.crypto.decrypt(tx, job.tenantId, `push_subscriptions.${column}:${row.id}`, value);
      try {
        const endpoint = await open('endpoint_enc', row.endpointEnc);
        const p256dh = await open('p256dh_enc', row.p256dhEnc);
        opened.push({ row, endpoint, p256dh, auth: await open('auth_enc', row.authEnc) });
      } catch {
        outcomes.set(row.id, 'failed'); // that device only; the error never leaves this function
      }
    }
    return opened;
  });
  const payloadWithName = (customerName: string | null): string =>
    isScheduleTarget(target)
      ? buildSchedulePayload({ kind: target.kind, id: target.scheduleId, privacy: target.privacy })
      : isCampaignTarget(target)
        ? buildCampaignPayload({
            kind: target.kind,
            id: target.campaignId,
            privacy: target.privacy,
          })
        : isInventoryTarget(target)
          ? buildInventoryPayload({
              kind: target.kind,
              id: target.inventoryId,
              counts: target.counts,
              privacy: target.privacy,
            })
          : isAppointmentTarget(target)
            ? buildAppointmentPayload({
                kind: target.kind,
                appointmentId: target.appointmentId,
                privacy: target.privacy,
                customerName,
              })
            : buildNotificationPayload({
                kind: target.kind,
                conversationId: target.conversationId,
                ...(target.ref === undefined ? {} : { ref: target.ref }),
                privacy: target.privacy,
                customerName,
              });
  const named = payloadWithName('name' in target ? target.name : null);
  // Fail closed: an appointment push without the customer-visibility audience never names anyone.
  const nameRecipients = isAppointmentTarget(target) ? target.nameRecipients : undefined;
  const anonymous = isAppointmentTarget(target) ? payloadWithName(null) : named;
  const options = {
    TTL: PUSH_TTL_S,
    urgency: 'high',
    topic: topicOf(target),
    timeout: PUSH_SEND_TIMEOUT_MS,
    vapidDetails: {
      subject: push.subject,
      publicKey: push.publicKey,
      privateKey: push.privateKey(),
    },
  } satisfies Parameters<PushTransport>[2];
  const transport = deps.transport ?? webPushTransport;
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < devices.length) {
      const device = devices[next++]!;
      const plain = [device.endpoint.reveal(), device.p256dh.reveal(), device.auth.reveal()];
      try {
        const [endpoint, p256dh, auth] = plain.map((value) => value.toString('utf8'));
        const payload = nameRecipients?.has(device.row.userId) === true ? named : anonymous;
        await transport({ endpoint: endpoint!, keys: { p256dh: p256dh!, auth: auth! } }, payload, {
          ...options,
        });
        outcomes.set(device.row.id, 'sent');
      } catch (error) {
        const status = (error as { statusCode?: unknown } | null)?.statusCode; // never reported
        outcomes.set(device.row.id, status === 404 || status === 410 ? 'gone' : 'failed');
      } finally {
        for (const value of plain) value.fill(0);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PUSH_SEND_CONCURRENCY, devices.length) }, () => lane()),
  );
  const updatedAt = new Map<string, string>(devices.map((d) => [d.row.id, d.row.updatedAt]));
  await job.inTenant(async (tx) => {
    for (const [id, outcome] of outcomes) {
      // recordTestResult is the S3-14 bookkeeping: last_success_at / failure_count + 1.
      if (outcome === 'sent') await recordTestResult(tx, id, 'success');
      else if (outcome === 'failed') await recordTestResult(tx, id, 'failure');
      else await repo.deleteIfUnchanged(tx, id, updatedAt.get(id)!);
    }
  });
  const total = (o: Outcome) => [...outcomes.values()].filter((v) => v === o).length;
  await count(deps, job.tenantId, 'sent', total('sent'));
  await count(deps, job.tenantId, 'failed', total('failed'));
}
