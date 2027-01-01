// Background job contracts (CLAUDE.md invariants 1, 4, 6 and 7, S0-08; owner decision 1(a), 21/10).
// A job is born as an outbox event (`queue.job`) written in the business transaction, then relayed
// to BullMQ (S0-08c). Queues are shared by job kind (`media`, `push`, `campaign`, `reminder`,
// `maintenance`), plus
// one send queue per Zalo account (architecture §4 `send:<channel_account_id>`; BullMQ forbids ':'
// in a queue name, so it is `send-<channel_account_id>`), all under one Redis prefix. The closed
// catalogue fixes each type's queue kind and, per version, its data: a strict object of ids and
// codes only (no free text, phone or content). The payload never names a queue, prefix or options.
import { z } from 'zod';
import { CAMPAIGN_PUSH_KINDS, CUSTOMER_PUSH_KINDS, SHIFT_PUSH_KINDS } from './push.ts';

/** Outbox event type of a job, and the version of the envelope stored in its payload. */
export const JOB_EVENT_TYPE = 'queue.job';
export const JOB_ENVELOPE_VERSION = 1;

/** The one BullMQ key prefix: every queue key starts with `spamkt:`. */
export const QUEUE_PREFIX = 'spamkt';

/** Queues shared by every tenant, one per kind of work (a slow kind does not hold up another). */
export const SHARED_QUEUES = ['media', 'push', 'campaign', 'reminder', 'maintenance'] as const;
export type SharedQueueName = (typeof SHARED_QUEUES)[number];
export type SendQueueName = `send-${string}`;
export type QueueName = SharedQueueName | SendQueueName;
export type QueueKind = SharedQueueName | 'send';

/** A UUID, lowercased at parse time so payloads, columns and comparisons agree. */
const uuid = z.uuid().transform((v) => v.toLowerCase());
/** Job data: a strict object of ids (including nullable ids and lists) and closed code sets. */
const jobData = <
  S extends Record<
    string,
    | typeof uuid
    | z.ZodNullable<typeof uuid>
    | z.ZodOptional<typeof uuid>
    | z.ZodArray<typeof uuid>
    | z.ZodNumber
    | z.ZodEnum<Readonly<Record<string, string>>>
  >,
>(
  shape: S,
) => z.strictObject(shape);

/** The closed job catalogue: type -> queue kind ('send': the job's Zalo account queue) and data
 * schema per version. A new type or version is added here; enqueue and processors refuse others. */
export const JOB_CATALOGUE = {
  'media.download': { queue: 'media', data: { 1: jobData({ messageId: uuid }) } },
  // S26-02b: tenant-only; the worker finds due avatars itself (ids only, no URL in the payload).
  'channel.avatar_fetch': { queue: 'media', data: { 1: jobData({}) } },
  'push.deliver': { queue: 'push', data: { 1: jobData({ messageId: uuid }) } },
  // S3-15e1 (US-PUSH-03; brainstorm §3.7–8; invariants 1, 7): notification id only.
  'push.notify': { queue: 'push', data: { 1: jobData({ notificationId: uuid }) } },
  // S12-03a (US-KH-18): customer appointment push; ids and kind only, no name, phone or content.
  'customer_push.appointment': {
    queue: 'push',
    data: { 1: jobData({ appointmentId: uuid, kind: z.enum(CUSTOMER_PUSH_KINDS) }) },
  },
  'campaign.dispatch': { queue: 'campaign', data: { 1: jobData({ campaignId: uuid }) } },
  // S7-07c (erd.md decision 51): one tenant-scoped hourly tick for a continuous campaign version.
  'campaign.tick': {
    queue: 'campaign',
    data: {
      1: z.strictObject({
        campaignId: uuid,
        version: z.number().int().min(1),
        slot: z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3])$/),
      }),
    },
  },
  // S8-12c: one tenant-scoped hourly reconciliation for missed inventory auto-deductions.
  'inventory.reconcile': {
    queue: 'maintenance',
    data: {
      1: z.strictObject({
        slot: z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3])$/),
      }),
    },
  },
  // S13-01c: one tenant-scoped hourly catch-up of customer package auto-uses (48 h window).
  'customer_package.reconcile': {
    queue: 'maintenance',
    data: {
      1: z.strictObject({
        slot: z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3])$/),
      }),
    },
  },
  // S31-04: one tenant-scoped daily expiry of overdue customer packages (from 00:05 in Vietnam).
  'customer_package.expire': {
    queue: 'maintenance',
    data: { 1: z.strictObject({ day: z.iso.date() }) },
  },
  // S8-13d: one tenant-scoped daily inventory alert.
  'inventory.alert': {
    queue: 'maintenance',
    data: { 1: z.strictObject({ day: z.iso.date() }) },
  },
  // S32-07: one tenant-scoped daily expiry of overdue granted balance (from 00:05 in Vietnam).
  'customer_balance.expire': {
    queue: 'maintenance',
    data: { 1: z.strictObject({ day: z.iso.date() }) },
  },
  // S5-08b: v1 had no producer/handler or in-flight jobs before adding startsAt.
  'reminder.appointment': {
    queue: 'reminder',
    data: { 1: z.strictObject({ appointmentId: uuid, startsAt: z.iso.datetime() }) },
  },
  // S12-02a: ids and enums only (invariant 7): no phone, uid or text. Looks the customer's phone up
  // on the branch default account when there is no Zalo thread for a notice/reminder.
  'appointment.notice_lookup': {
    queue: 'reminder',
    data: {
      1: z.strictObject({
        appointmentId: uuid,
        kind: z.enum(['received', 'confirmed', 'rejected', 'reminder_24h', 'reminder_2h']),
        reminderId: uuid.nullable(),
        reasonCode: z.enum(['customer_request', 'unavailable', 'other']).nullable(),
      }),
    },
  },
  // S3-16b (US-INB-14; brainstorm §3.3; invariants 1, 7): conversation id only. Its worker comes
  // in S3-16c; until then the job waits in the `reminder` queue.
  'sla.check': { queue: 'reminder', data: { 1: jobData({ conversationId: uuid }) } },
  // S36-02: a call still ringing after CALL_RING_SECONDS becomes missed. Call id only.
  'call.ring_timeout': { queue: 'reminder', data: { 1: jobData({ callId: uuid }) } },
  'booking.proposal_expiry': {
    queue: 'reminder',
    data: { 1: z.strictObject({ appointmentId: uuid, proposedStartsAt: z.iso.datetime() }) },
  },
  'booking.pending_overdue': { queue: 'reminder', data: { 1: jobData({ appointmentId: uuid }) } },
  // S6-06b (Q-51 1a; invariants 4, 7): an inbound message that matched an opt-out keyword. Ids and
  // the message time only, never its text; the runner re-reads and re-checks the message.
  'customer.opt_out_detect': {
    queue: 'reminder',
    data: {
      1: z.strictObject({ messageId: uuid, conversationId: uuid, sentAt: z.iso.datetime() }),
    },
  },
  // S4-11a: in-app notification of an appointment event to the staff who may see and approve it.
  // Ids and the kind only (invariant 7); the runner re-reads the appointment.
  'appointment.notify': {
    queue: 'reminder',
    data: {
      1: jobData({
        appointmentId: uuid,
        kind: z.enum([
          'appointment_pending',
          'appointment_pending_overdue',
          'appointment_assigned',
          'appointment_proposal_failed',
        ]),
      }),
    },
  },
  'campaign.notify': {
    queue: 'reminder',
    data: {
      1: jobData({
        campaignId: uuid,
        kind: z.enum(CAMPAIGN_PUSH_KINDS),
        version: z.number().int().min(1),
      }),
    },
  },
  'shift.notify': {
    queue: 'reminder',
    data: {
      1: jobData({
        kind: z.enum(SHIFT_PUSH_KINDS),
        branchId: uuid,
        refId: uuid,
        opId: uuid,
        // Batches of one change share this id for the dedupe key; absent means the job's own opId.
        groupId: uuid.optional(),
        actorId: uuid.nullable(),
        userIds: z.array(uuid).max(200),
        appointmentIds: z.array(uuid).max(200),
      }),
    },
  },
  // Expired session / token cleanup of the envelope's tenant (S1-06): no data, the tenant is all.
  'auth.token_cleanup': { queue: 'maintenance', data: { 1: jobData({}) } },
  'channel.profile_sweep': { queue: 'maintenance', data: { 1: jobData({}) } },
  // S15-15e: friend rows with a globalId become customers per tenant in bounded batches.
  'channel.contact_sweep': { queue: 'maintenance', data: { 1: jobData({}) } },
  // S26-02d: bounded avatar backfill/refresh for non-friend users, one tenant-only job per bucket.
  'channel.avatar_backfill': { queue: 'maintenance', data: { 1: jobData({}) } },
  // Expired booking holds are cleaned per tenant in bounded batches (S4-06b).
  'booking.hold_cleanup': { queue: 'maintenance', data: { 1: jobData({}) } },
  // S28-06: per-tenant sweep that closes past-due appointments.
  'booking.appointment_past_due': { queue: 'maintenance', data: { 1: jobData({}) } },
  // S7-15a: customer export jobs contain only the export row id; filters and files stay private.
  'customer.export': {
    queue: 'maintenance',
    data: { 1: jobData({ exportId: uuid }) },
  },
  // S7-14b: an import job holds only the import row id; the file and its rows stay private.
  'customer.import': { queue: 'maintenance', data: { 1: jobData({ importId: uuid }) } },
  // Phone lookups of a list uploaded into a segment: one row per turn, then it delays itself.
  'customer.import_lookup': { queue: 'maintenance', data: { 1: jobData({ importId: uuid }) } },
  // Purges the stored file of an import, export, package import (S13-08c) or product import
  // (S25-04b); the row is kept.
  'customer.file_purge': {
    queue: 'maintenance',
    data: {
      1: z.strictObject({
        kind: z.enum(['import', 'export', 'package_import', 'product_import']),
        id: uuid,
      }),
    },
  },
  // Nulls the stored counter code (code_enc) of one verification code once it has expired (S24-03a).
  'portal.code_scrub': { queue: 'maintenance', data: { 1: z.strictObject({ codeId: uuid }) } },
  'message.send': {
    queue: 'send',
    data: { 1: jobData({ messageId: uuid, priority: z.enum(['manual', 'reminder', 'campaign']) }) },
  },
  // S6-09b (invariant 6; erd.md decisions 42-43): one campaign recipient queued on its account's
  // send queue, always at campaign priority. The message row is created by the send runner.
  'campaign.send': { queue: 'send', data: { 1: jobData({ recipientId: uuid }) } },
} as const satisfies Record<string, { queue: QueueKind; data: Record<number, z.ZodType> }>;
export type JobType = keyof typeof JOB_CATALOGUE;
export const JOB_TYPES = Object.keys(JOB_CATALOGUE) as [JobType, ...JobType[]];

/** BullMQ priority of a send job by its data.priority (1 runs first): staff chat before
 * appointment reminders before campaigns (CLAUDE.md invariant 6, zalo-channel skill). */
export const SEND_PRIORITY = { manual: 1, reminder: 2, campaign: 3 } as const;
export type SendPriority = keyof typeof SEND_PRIORITY;

/** The send priority of a job: campaign.send is always 'campaign', message.send carries its own;
 * undefined for any other type or an unknown priority (the relay refuses such a send job). */
export function sendPriorityOfJob(job: {
  type: JobType;
  data: Record<string, unknown>;
}): SendPriority | undefined {
  if (job.type === 'campaign.send') return 'campaign';
  if (job.type !== 'message.send') return undefined;
  const priority = job.data.priority;
  return typeof priority === 'string' && Object.hasOwn(SEND_PRIORITY, priority)
    ? (priority as SendPriority)
    : undefined;
}

/** The data schema of (type, version); undefined for a version this build does not know. */
export function jobDataSchema(type: JobType, version: number): z.ZodType | undefined {
  const versions: Record<number, z.ZodType> = JOB_CATALOGUE[type].data;
  return Object.hasOwn(versions, version) ? versions[version] : undefined;
}

/** The send queue of one Zalo account: built only here, from a validated UUID. */
export function sendQueueName(channelAccountId: string): SendQueueName {
  return `send-${uuid.parse(channelAccountId)}`;
}

/** The Zalo account of a send queue name (`send-<lowercase uuid>`), else undefined. */
export function accountOfQueue(queue: unknown): string | undefined {
  const id = typeof queue === 'string' && queue.startsWith('send-') ? queue.slice(5) : '';
  return uuid.safeParse(id).success && id === id.toLowerCase() ? id : undefined;
}

/** True for the name of a catalogue queue (shared, or send-<lowercase uuid>). */
export function isQueueName(value: unknown): value is QueueName {
  return (SHARED_QUEUES as readonly unknown[]).includes(value) || !!accountOfQueue(value);
}

export const queueKind = (queue: QueueName): QueueKind =>
  accountOfQueue(queue) ? 'send' : (queue as SharedQueueName);

export function queueOfJob(job: { type: JobType; channelAccountId?: string }): QueueName {
  const kind = JOB_CATALOGUE[job.type].queue;
  return kind === 'send' ? sendQueueName(job.channelAccountId ?? '') : kind;
}

const jobFields = {
  tenantId: uuid,
  type: z.enum(JOB_TYPES),
  /** Version of this job type's data schema; processors register handlers per version. */
  version: z.int().positive().max(1_000),
  /** The Zalo account of a send job (its queue); absent on every other job. */
  channelAccountId: uuid.optional(),
  data: z.record(z.string(), z.unknown()),
};

/** A send job needs its account; any other job must not carry one. */
function checkAccount(job: { type: JobType; channelAccountId?: string }, ctx: z.RefinementCtx) {
  if ((JOB_CATALOGUE[job.type].queue === 'send') !== (job.channelAccountId !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['channelAccountId'], message: 'invalid' });
  }
}

/** What enqueue accepts: the job without its id, its data valid for a catalogue (type, version). */
export const jobRequestSchema = z
  .strictObject(jobFields)
  .superRefine(checkAccount)
  .transform((job, ctx) => {
    const data = jobDataSchema(job.type, job.version)?.safeParse(job.data);
    if (data?.success) return { ...job, data: data.data as Record<string, unknown> };
    ctx.addIssue({ code: 'custom', path: ['data'], message: 'invalid' });
    return z.NEVER;
  });
export type JobRequest = z.input<typeof jobRequestSchema>;

/** The job payload in the outbox and in BullMQ. jobId is the outbox event id: stable across
 * redeliveries, so handlers make their effect idempotent on (tenantId, jobId). */
export const jobEnvelopeSchema = z
  .strictObject({ ...jobFields, jobId: uuid })
  .superRefine(checkAccount);
export type JobEnvelope = z.output<typeof jobEnvelopeSchema>;
