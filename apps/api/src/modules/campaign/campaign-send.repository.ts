// S6-09c; CLAUDE.md invariants 1, 6; erd.md decisions 42, 43, 47. The DB steps of the campaign.send
// job, inside the runner's withTenant. peekCampaignRecipient reads the recipient without a lock;
// prepareCampaignSend rechecks every rule in ONE transaction and either creates the campaign
// message (attempt 0 already claimed, no job: the runner pushes it after commit) or drops the
// recipient (skipped(reason) or back to pending). A dropped recipient never has a messages row.
// With `checkOnly` it stops where the message would be made (the runner rechecks before it takes
// the limiter, so a dropped recipient never holds the account's gap).
// Lock order (decision 42): campaigns FOR SHARE → the recipient's customer FOR NO KEY UPDATE →
// campaign_enrollments FOR UPDATE (continuous only) → campaign_recipients FOR UPDATE → the
// customer's user threads FOR UPDATE (ordered by id) → messages; none on channel_accounts
// (zalo-channel gotcha #456). The customer lock serializes with a merge (which locks both customers
// before moving conversations) and with ingest; the thread locks serialize with a staff reply
// (writeQueued locks its conversation). Every fact (merged, thread owner, broadcast lineage sends,
// opt-out, open thread, 24h contact) is read after those locks, so checks and message creation see
// the same profile and threads.
import {
  type CampaignAudienceOptions,
  type CampaignDeferReason,
  type CampaignSkipReason,
  type EnrollmentStopReason,
  campaignCustomerName,
  decideStepSend,
  decideRecipient,
  effectiveBookingSettings,
  publicBookingUrl,
  renderCampaignTemplate,
  templateUsesBookingLink,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { createCampaignLink, newCampaignLinkToken } from '../booking/booking-link.repository.js';
import { isBlockedConversation } from '../channel/blocked-contacts.js';
import { queueCampaignMessage } from '../chat/send/outbound.repository.js';
import { isCustomerOptedOut } from '../customer/opt-out.repository.js';
import type { CampaignRow } from './campaign.repository.js';
import { campaignGate } from './campaign-dispatch.repository.js';
import {
  CAMPAIGN_QUEUED_MAX_MS,
  feedRules,
  lineageAlreadyReached,
} from './campaign-feed.repository.js';
import { isCustomerAccountDisabled, isFriendConversation } from './campaign-friend.js';
import { RESEND_NEVER_LEFT, resendIsMoot, skipSet } from './campaign-prior.js';
import { contactFacts } from './segment-preview.repository.js';
import {
  evaluateEnrollmentStop,
  lineageStepAlreadyReached,
  stopEnrollment,
} from './campaign-enrollment-stop.repository.js';

/** The campaign message key of one recipient (decision 42): UUID v5 of (campaign, customer), and of
 * the resend number once the recipient is resent (its first message keeps its own key). */
export const campaignExternalMessageId = (campaignId: string, customerId: string, resend = 0) =>
  uuidv5(
    `${campaignId.toLowerCase()}/${customerId.toLowerCase()}${resend > 0 ? `/resend/${resend}` : ''}`,
    uuidv5.URL,
  ).toLowerCase();

/** The campaign message key of one continuous enrollment step. */
export const campaignStepExternalMessageId = (
  campaignId: string,
  enrollmentId: string,
  stepNo: number,
) =>
  uuidv5(
    `${campaignId.toLowerCase()}/${enrollmentId.toLowerCase()}/${stepNo}`,
    uuidv5.URL,
  ).toLowerCase();

const ISO_US = (col: string) =>
  sql.raw(`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

export type PeekResult =
  | { kind: 'gone' }
  | { kind: 'settle'; messageId: string; messageSentAt: string }
  | { kind: 'ready'; externalMessageId: string };

/** The recipient of a campaign.send job on `accountId`: gone (missing, another account or tenant,
 * no longer queued), settle (its message exists: a re-run), or ready to be sent. */
export async function peekCampaignRecipient(
  tx: Tx,
  recipientId: string,
  accountId: string,
): Promise<PeekResult> {
  const { rows } = await tx.execute<{
    campaign: string;
    customer: string;
    enrollment: string | null;
    stepNo: number | null;
    account: string;
    status: string;
    messageId: string | null;
    messageSentAt: string | null;
    resend: number;
  }>(sql`SELECT campaign_id::text AS campaign, customer_id::text AS customer,
      enrollment_id::text AS enrollment, step_no AS "stepNo", resend_count AS resend,
      channel_account_id::text AS account, status, message_id::text AS "messageId",
      ${ISO_US('message_sent_at')} AS "messageSentAt"
    FROM campaign_recipients WHERE id = ${recipientId}::uuid`);
  const r = rows[0];
  if (r === undefined || r.account.toLowerCase() !== accountId.toLowerCase())
    return { kind: 'gone' };
  if (r.status !== 'queued') return { kind: 'gone' };
  if (r.messageId !== null && r.messageSentAt !== null)
    return { kind: 'settle', messageId: r.messageId, messageSentAt: r.messageSentAt };
  if (r.enrollment !== null) {
    if (r.stepNo === null) return { kind: 'gone' };
    return {
      kind: 'ready',
      externalMessageId: campaignStepExternalMessageId(r.campaign, r.enrollment, r.stepNo),
    };
  }
  return {
    kind: 'ready',
    externalMessageId: campaignExternalMessageId(r.campaign, r.customer, r.resend),
  };
}

export type PrepareResult =
  | { kind: 'send'; messageId: string; sentAt: string }
  /** checkOnly: every rule passes, nothing was written. `friend`: whose quota the send takes. */
  | { kind: 'ready'; friend: boolean }
  | { kind: 'settle'; messageId: string; messageSentAt: string }
  | { kind: 'dropped' }
  /** retryOf: the campaign is paused (or the tenant gate is shut); nothing was written. */
  | { kind: 'wait' }
  | { kind: 'gone' };

type CampaignLock = {
  kind: string;
  status: string;
  template: string | null;
  imageKey: string | null;
  imageMime: string;
  imageSize: number;
  imageWidth: number;
  imageHeight: number;
  trigger: { type: string } | null;
  steps: { template: string }[] | null;
  endsAtMs: number | null;
  linkOrigin: string | null;
  createdBy: string;
  branchId: string;
  rulesSnapshot: CampaignRow['rulesSnapshot'];
} & CampaignAudienceOptions;
type RecipientLock = {
  tenant: string;
  campaign: string;
  customer: string;
  conversation: string | null;
  status: string;
  dueAtMs: number;
  messageId: string | null;
  messageSentAt: string | null;
  resend: number;
  expired: boolean;
};

/** A queued recipient still without a message after CAMPAIGN_QUEUED_MAX_MS (its job lost or
 * failing): skipped send_expired, so the feed ends and the account's waiting slot is free. True
 * when the job has nothing left to do: the row was expired here, or is no longer queued on
 * `accountId`. False when it is still queued with a message (its job must settle it). */
export async function expireCampaignRecipient(
  tx: Tx,
  recipientId: string,
  accountId: string,
): Promise<boolean> {
  const { rows } = await tx.execute<{ done: boolean }>(sql`WITH expired AS (
      UPDATE campaign_recipients SET ${skipSet('send_expired')}
      WHERE id = ${recipientId}::uuid AND channel_account_id = ${accountId}::uuid
        AND status = 'queued' AND message_id IS NULL
      RETURNING id)
    SELECT EXISTS (SELECT 1 FROM expired) OR NOT EXISTS (SELECT 1 FROM campaign_recipients
      WHERE id = ${recipientId}::uuid AND channel_account_id = ${accountId}::uuid
        AND status = 'queued') AS done`);
  return rows[0]?.done === true;
}

/** `retryOf`: the recipient's message whose retry is dropped (a deferral reason then names the rule
 * that failed, e.g. window_closed); otherwise only a recipient without a message is skipped. */
async function skipped(
  tx: Tx,
  recipientId: string,
  reason:
    | CampaignSkipReason
    | CampaignDeferReason
    | 'expired'
    | 'campaign_ended'
    | 'steps_changed'
    | EnrollmentStopReason,
  retryOf?: string,
) {
  const message =
    retryOf === undefined ? sql`message_id IS NULL` : sql`message_id = ${retryOf}::uuid`;
  const set = skipSet(reason, retryOf === undefined ? undefined : RESEND_NEVER_LEFT);
  await tx.execute(sql`UPDATE campaign_recipients SET ${set}
    WHERE id = ${recipientId}::uuid AND status = 'queued' AND ${message}`);
  return { kind: 'dropped' } as const;
}

/** Back to the feed: the campaign.dispatch job keeps running while a recipient of the campaign is
 * pending or queued without a message (hasUnfinishedRecipients), so it picks this one up again
 * when the campaign and its rules allow. */
async function backToPending(tx: Tx, recipientId: string) {
  await tx.execute(sql`UPDATE campaign_recipients SET status = 'pending', queued_at = NULL,
      updated_at = clock_timestamp()
    WHERE id = ${recipientId}::uuid AND status = 'queued' AND message_id IS NULL`);
  return { kind: 'dropped' } as const;
}

/** S6-09c (invariant 6): the rules again before a retry attempt of the campaign message
 * `messageId` (its earlier attempt never left): ready (push it), wait (paused: delay, no push) or
 * dropped/gone (never push; a dropped recipient was skipped with the failing rule). The caller
 * fails the message in the same transaction. */
export async function recheckCampaignRetry(
  tx: Tx,
  input: { messageId: string; accountId: string; now: number },
): Promise<PrepareResult> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id
    FROM campaign_recipients
    WHERE message_id = ${input.messageId}::uuid AND channel_account_id = ${input.accountId}::uuid`);
  const recipientId = rows[0]?.id;
  if (recipientId === undefined) return { kind: 'gone' };
  return prepareCampaignSend(tx, { ...input, recipientId, retryOf: input.messageId });
}

/** Rechecks the rules of a queued recipient on `accountId` at `now` and creates its message
 * (erd.md decision 43), or drops it. Without `checkOnly` the caller holds the limiter
 * reservations. `retryOf` (recheckCampaignRetry): the recipient's existing message, checked
 * only (no expiry, link or text: they were settled when it was made); a paused campaign waits. */
export async function prepareCampaignSend(
  tx: Tx,
  input: {
    recipientId: string;
    accountId: string;
    now: number;
    checkOnly?: boolean;
    retryOf?: string;
  },
): Promise<PrepareResult> {
  const { recipientId, accountId, now, retryOf } = input;
  const skip = (
    reason:
      | CampaignSkipReason
      | CampaignDeferReason
      | 'expired'
      | 'campaign_ended'
      | 'steps_changed'
      | EnrollmentStopReason,
  ) => skipped(tx, recipientId, reason, retryOf);
  const defer = () =>
    retryOf === undefined ? backToPending(tx, recipientId) : ({ kind: 'wait' } as const);
  const head = await tx.execute<{
    campaign: string;
    customer: string;
    enrollment: string | null;
    stepNo: number | null;
  }>(sql`SELECT campaign_id::text AS campaign, customer_id::text AS customer,
      enrollment_id::text AS enrollment, step_no AS "stepNo"
    FROM campaign_recipients
    WHERE id = ${recipientId}::uuid AND channel_account_id = ${accountId}::uuid`);
  const campaignId = head.rows[0]?.campaign;
  const customerId = head.rows[0]?.customer;
  const enrollmentId = head.rows[0]?.enrollment ?? null;
  const stepNo = head.rows[0]?.stepNo ?? null;
  if (campaignId === undefined || customerId === undefined) return { kind: 'gone' };

  const locked = await tx.execute<CampaignLock>(sql`SELECT kind, status, template, trigger, steps,
      image_key AS "imageKey", image_mime AS "imageMime", image_size AS "imageSize",
      image_width AS "imageWidth", image_height AS "imageHeight",
      (extract(epoch FROM ends_at) * 1000)::float8 AS "endsAtMs",
      link_origin AS "linkOrigin", created_by::text AS "createdBy", branch_id::text AS "branchId",
      rules_snapshot AS "rulesSnapshot", message_first AS "messageFirst",
      include_open_conversations AS "includeOpenConversations",
      include_recent_contacts AS "includeRecentContacts", lookup_unknown AS "lookupUnknown"
    FROM campaigns WHERE id = ${campaignId}::uuid FOR SHARE`);
  const campaign = locked.rows[0];
  if (campaign === undefined) return { kind: 'gone' };
  const continuous = campaign.kind !== 'broadcast';
  if (continuous !== (enrollmentId !== null)) return { kind: 'gone' };

  // Lock the enrollment owner first. A merge that commits while this waits must be visible before
  // resolving the kept profile or checking the recipient's conversation.
  const owner = await tx.execute<{
    merged: boolean;
    resolvedCustomer: string;
  }>(sql`SELECT merged_into_id IS NOT NULL AS merged,
      coalesce(merged_into_id, id)::text AS "resolvedCustomer"
    FROM customers WHERE id = ${customerId}::uuid FOR NO KEY UPDATE`);
  const lockedOwner = owner.rows[0];
  if (lockedOwner === undefined) return { kind: 'gone' };
  const resolvedCustomerId = lockedOwner.resolvedCustomer;

  let enrollmentStatus: string | null = null;
  let enrollmentStopReason: EnrollmentStopReason | null = null;
  if (continuous) {
    const enrollment = await tx.execute<{
      status: string;
      stopReason: EnrollmentStopReason | null;
    }>(sql`SELECT status, stop_reason AS "stopReason"
      FROM campaign_enrollments WHERE id = ${enrollmentId}::uuid FOR UPDATE`);
    const lockedEnrollment = enrollment.rows[0];
    if (lockedEnrollment === undefined) return { kind: 'gone' };
    enrollmentStatus = lockedEnrollment.status;
    enrollmentStopReason = lockedEnrollment.stopReason;
  }

  const held =
    await tx.execute<RecipientLock>(sql`SELECT current_setting('app.tenant_id') AS tenant,
      campaign_id::text AS campaign, customer_id::text AS customer,
      conversation_id::text AS conversation, status, message_id::text AS "messageId",
      ${ISO_US('message_sent_at')} AS "messageSentAt",
      (extract(epoch FROM due_at) * 1000)::float8 AS "dueAtMs", resend_count AS resend,
      queued_at < clock_timestamp() - ${CAMPAIGN_QUEUED_MAX_MS}::bigint * interval '1 millisecond'
        AS expired
    FROM campaign_recipients
    WHERE id = ${recipientId}::uuid AND channel_account_id = ${accountId}::uuid FOR UPDATE`);
  const r = held.rows[0];
  if (r === undefined || r.campaign !== campaignId || r.customer !== customerId)
    return { kind: 'gone' };
  if (r.status !== 'queued') return { kind: 'gone' };
  if (retryOf !== undefined) {
    if (r.messageId?.toLowerCase() !== retryOf.toLowerCase()) return { kind: 'gone' };
  } else if (r.messageId !== null && r.messageSentAt !== null)
    return { kind: 'settle', messageId: r.messageId, messageSentAt: r.messageSentAt };
  // Cancelled or completed first: the reason says why it was never sent, even past the bound.
  if (campaign.status === 'cancelled') return skip('campaign_cancelled');
  if (campaign.status === 'completed')
    return skip(continuous ? 'campaign_ended' : 'campaign_completed');
  if (continuous && enrollmentStatus !== 'active')
    return enrollmentStopReason === null ? skip('campaign_ended') : skip(enrollmentStopReason);
  if (continuous && lockedOwner.merged) {
    await stopEnrollment(tx, enrollmentId!, 'merged', campaignId);
    return skip('merged');
  }
  if (r.expired && retryOf === undefined) return skip('send_expired');
  if (continuous && campaign.endsAtMs !== null && campaign.endsAtMs <= now)
    return skip('campaign_ended');
  // Paused keeps its audience: back to the feed, which picks the recipient up on resume.
  if (campaign.status === 'paused' || campaign.status === 'auto_paused') return defer();
  // Continuous campaigns wait for a non-running state to return to running; broadcast edits can
  // change the audience, so preserve their audience_changed skip.
  if (campaign.status !== 'running') return continuous ? defer() : skip('audience_changed');
  if (!(await campaignGate(tx))) return defer();

  const account = await tx.execute<{ lifecycle: string }>(
    sql`SELECT lifecycle FROM channel_accounts WHERE id = ${accountId}::uuid`,
  );
  if (account.rows[0]?.lifecycle === 'removed') return skip('channel_removed');
  if (r.conversation === null) return skip('no_thread');
  // Platform block (a Zalo system account): never message it, whatever enrolled it. A retry of an
  // already queued message is skipped too.
  if (await isBlockedConversation(tx, r.conversation)) return skip('opted_out');

  const person = await tx.execute<{
    fullName: string | null;
    displayName: string | null;
  }>(sql`SELECT full_name AS "fullName", display_name AS "displayName"
    FROM customers WHERE id = ${resolvedCustomerId}::uuid`);
  const customer = person.rows[0];
  if (customer === undefined) return { kind: 'gone' };

  // The customer's user threads (contactFacts reads them) and the recipient's thread, locked
  // before any fact is read: a staff reply or an inbound message committed meanwhile is seen.
  await tx.execute(sql`SELECT id FROM conversations
    WHERE (customer_id = ${resolvedCustomerId}::uuid AND thread_type = 'user')
      OR id = ${r.conversation}::uuid
    ORDER BY id FOR UPDATE`);
  // A resend: its earlier message may have been confirmed, or answered, since the resume.
  if (r.resend > 0 && (await resendIsMoot(tx, recipientId))) return skip('recent_contact');
  // The thread still belongs to the checked profile (a merge moves it only while holding the
  // customer lock, held here): otherwise it was never checked for the profile it now belongs to.
  const thread = await tx.execute<{ customer: string | null; untouched: boolean }>(sql`SELECT
      customer_id::text AS customer,
      (last_message_id IS NULL AND last_inbound_at IS NULL) AS untouched
    FROM conversations WHERE id = ${r.conversation}::uuid`);
  if (continuous) {
    const stopReason = await evaluateEnrollmentStop(tx, {
      campaignId,
      enrollmentId: enrollmentId!,
      customerId: resolvedCustomerId,
      now,
    });
    if (stopReason !== null) return skip(stopReason);
  }
  if (thread.rows[0]?.customer !== resolvedCustomerId || (!continuous && lockedOwner.merged))
    return skip('merged');
  if (continuous && stepNo === null) return skip('steps_changed');
  if (
    continuous &&
    (await lineageStepAlreadyReached(tx, {
      campaignId,
      customerId: resolvedCustomerId,
      stepNo: stepNo!,
      recipientId,
      now,
    }))
  )
    return skip('merged');
  const template = continuous ? campaign.steps?.[stepNo! - 1]?.template : campaign.template;
  if (template === undefined || template === null) return skip('steps_changed');
  if (!continuous && (await lineageAlreadyReached(tx, campaignId, resolvedCustomerId)))
    return skip('merged');
  // S34-01a: staff opened the thread but nobody wrote in it yet, whatever its status (it can be
  // marked done while empty); a campaign writes first only when its
  // creator chose so (messageFirst).
  if (thread.rows[0].untouched && !campaign.messageFirst) return skip('no_thread');

  const [facts] = await contactFacts(tx, [resolvedCustomerId], accountId);
  const lastContact = facts?.lastContactAt ?? null;
  const optedOut = await isCustomerOptedOut(tx, resolvedCustomerId);
  const decisionInput = {
    now,
    rules: await feedRules(tx, campaign),
    merged: !continuous && lockedOwner.merged,
    hasThread: true,
    options: campaign,
    optedOut,
    accountDisabled: await isCustomerAccountDisabled(
      tx,
      resolvedCustomerId,
      accountId,
      r.conversation,
    ),
    conversationStatuses: facts?.statuses ?? [],
    lastContactAt: lastContact === null ? null : Number(lastContact),
    queuedAtTimes: [],
  };
  const decision =
    continuous && retryOf === undefined
      ? decideStepSend({
          ...decisionInput,
          dueAt: r.dueAtMs,
          sameLocalDayOnly: campaign.trigger?.type === 'birthday' && stepNo === 1,
        })
      : decideRecipient(decisionInput);
  if (decision.action === 'skip') return skip(decision.reason);
  if (decision.action === 'defer') {
    if (retryOf === undefined) return backToPending(tx, recipientId);
    return decision.reason === 'not_due' ? { kind: 'wait' } : skip(decision.reason);
  }
  const ready = async () =>
    ({ kind: 'ready', friend: await isFriendConversation(tx, r.conversation!) }) as const;
  if (retryOf !== undefined) return ready();

  const branch = await tx.execute<{ name: string }>(
    sql`SELECT name FROM branches WHERE id = ${campaign.branchId}::uuid`,
  );
  // The token is made first and the link inserted only once the text renders, so a skipped
  // recipient never leaves a live booking link.
  let link: ReturnType<typeof newCampaignLinkToken> | null = null;
  if (templateUsesBookingLink(template)) {
    const tenant = await tx.execute<{ settings: unknown }>(
      sql`SELECT settings FROM tenants WHERE id = current_setting('app.tenant_id')::uuid`,
    );
    const enabled = effectiveBookingSettings(tenant.rows[0]?.settings).publicEnabled;
    if (campaign.linkOrigin === null || !enabled)
      return skipped(tx, recipientId, 'link_unavailable');
    link = newCampaignLinkToken();
  }
  const rendered = renderCampaignTemplate(template, {
    customerName: campaignCustomerName(customer.fullName, customer.displayName),
    branchName: branch.rows[0]?.name ?? '',
    bookingLink:
      link === null || campaign.linkOrigin === null
        ? null
        : publicBookingUrl(campaign.linkOrigin, link.token),
  });
  if (!rendered.ok) return skipped(tx, recipientId, 'link_unavailable');
  if (input.checkOnly === true) return ready();

  if (link !== null)
    await createCampaignLink(tx, {
      tenantId: r.tenant,
      customerId: resolvedCustomerId,
      branchId: campaign.branchId,
      conversationId: r.conversation,
      campaignId,
      createdBy: campaign.createdBy,
      bytes: link.bytes,
    });
  const { id, sentAt } = await queueCampaignMessage(tx, {
    tenantId: r.tenant,
    conversationId: r.conversation,
    accountId,
    externalMessageId: continuous
      ? campaignStepExternalMessageId(campaignId, enrollmentId!, stepNo!)
      : campaignExternalMessageId(campaignId, r.customer, r.resend),
    text: rendered.text,
    // US-CMP-26: one shared object, one attachment row per recipient; read under the campaign lock.
    ...(campaign.imageKey === null
      ? {}
      : {
          image: {
            storageKey: campaign.imageKey,
            mimeType: campaign.imageMime,
            sizeBytes: campaign.imageSize,
            width: campaign.imageWidth,
            height: campaign.imageHeight,
          },
        }),
  });
  await tx.execute(sql`UPDATE campaign_recipients SET message_id = ${id}::uuid,
      message_sent_at = ${sentAt}::timestamptz, updated_at = clock_timestamp()
    WHERE id = ${recipientId}::uuid`);
  return { kind: 'send', messageId: id, sentAt };
}
