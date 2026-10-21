// Background job contracts (CLAUDE.md invariants 1, 4 and 6, S0-08; owner decision 1(a), 21/10).
// A job is born as an outbox event (`queue.job`) written in the business transaction, then relayed
// to BullMQ (S0-08c). Queues are shared by job kind (`media`, `push`, `campaign`, `reminder`), plus
// one send queue per Zalo account (architecture §4 `send:<channel_account_id>`; BullMQ forbids ':'
// in a queue name, so it is `send-<channel_account_id>`), all under one Redis prefix. The queue of a
// job follows from its type through the closed catalogue below (and, for a send job, its
// channelAccountId): the payload never names a queue, a prefix or BullMQ options. Every job carries
// its tenant; the processor runs the handler inside withTenant(envelope.tenantId).
import { z } from 'zod';

/** Outbox event type of a job, and the version of the envelope stored in its payload. */
export const JOB_EVENT_TYPE = 'queue.job';
export const JOB_ENVELOPE_VERSION = 1;

/** The one BullMQ key prefix: every queue key starts with `spamkt:`. */
export const QUEUE_PREFIX = 'spamkt';

/** Queues shared by every tenant, one per kind of work (a slow kind does not hold up another). */
export const SHARED_QUEUES = ['media', 'push', 'campaign', 'reminder'] as const;
export type SharedQueueName = (typeof SHARED_QUEUES)[number];
export type SendQueueName = `send-${string}`;
export type QueueName = SharedQueueName | SendQueueName;

/** The closed job catalogue: job type -> queue kind ('send': the job's Zalo account queue). A new
 * job type is added here; enqueue and the processors refuse any other. */
export const JOB_CATALOGUE = {
  'media.download': 'media',
  'push.deliver': 'push',
  'campaign.dispatch': 'campaign',
  'reminder.appointment': 'reminder',
  'message.send': 'send',
} as const satisfies Record<string, SharedQueueName | 'send'>;
export type JobType = keyof typeof JOB_CATALOGUE;
export const JOB_TYPES = Object.keys(JOB_CATALOGUE) as [JobType, ...JobType[]];

/** A UUID, lowercased at parse time so payloads, columns and comparisons agree. */
const uuid = z.uuid().transform((v) => v.toLowerCase());

/** The send queue of one Zalo account: built only here, from a validated UUID. */
export function sendQueueName(channelAccountId: string): SendQueueName {
  return `send-${uuid.parse(channelAccountId)}`;
}

/** True for the name of a catalogue queue (shared, or send-<lowercase uuid>). */
export function isQueueName(value: unknown): value is QueueName {
  if (typeof value !== 'string') return false;
  if ((SHARED_QUEUES as readonly string[]).includes(value)) return true;
  const id = value.startsWith('send-') ? value.slice(5) : '';
  return uuid.safeParse(id).success && id === id.toLowerCase();
}

/** The queue a job belongs to. */
export function queueOfJob(job: { type: JobType; channelAccountId?: string }): QueueName {
  const kind = JOB_CATALOGUE[job.type];
  if (kind !== 'send') return kind;
  return sendQueueName(job.channelAccountId ?? '');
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
  if ((JOB_CATALOGUE[job.type] === 'send') !== (job.channelAccountId !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['channelAccountId'], message: 'invalid' });
  }
}

/** What enqueue accepts: the job without its id (enqueue assigns a UUID v7). */
export const jobRequestSchema = z.strictObject(jobFields).superRefine(checkAccount);
export type JobRequest = z.input<typeof jobRequestSchema>;

/** The job payload in the outbox and in BullMQ. jobId is the outbox event id: stable across
 * redeliveries, so handlers make their effect idempotent on (tenantId, jobId). */
export const jobEnvelopeSchema = z
  .strictObject({ ...jobFields, jobId: uuid })
  .superRefine(checkAccount);
export type JobEnvelope = z.output<typeof jobEnvelopeSchema>;
