// Background jobs (CLAUDE.md invariants 1, 4, 6 and 7, S0-08b; owner decision 1(a), 21/10).
// enqueue(tx, request, account?) writes a `queue.job` outbox event in the caller's transaction (never
// Redis), parsed once against the catalogue; the relay (S0-08c) adds it to queueOfJob's queue. RLS
// WITH CHECK rejects another tenant's job; any refusal aborts the transaction (no swallow-and-commit).
// Send jobs: the account must be the tenant's. enqueue takes it only as an AccountRef minted by
// verifyAccount(tx, id, accountBelongsToTenant), valid in that tx only (forged/reused refs refused);
// a send queue's processor needs an AccountOwnership hook (accountOfTenant, channel-account.repository)
// and a refusal is permanent (JOB_ACCOUNT_FOREIGN). A handler gets the check in its own job
// transaction. A runner gets it once, in a separate short withTenant before run(): it is not held
// over the runner's I/O, so the send runner (S2-14c) must re-check tenant and account in the
// transaction that claims the message.
// jobProcessor: envelope -> queue -> known (type, version) -> data -> account -> handler in
// withTenant(envelope.tenantId), or a runner with short inTenant transactions. A runner may
// delay(ms) or rateLimit(ms) its job:
// DelayedError / RateLimitError pass through unlogged, spending no attempt. An unknown version
// (rolling deploy) is delayed 30 s without spending an attempt, for up to 24 h after it was added. Handler errors: 23505 completes the job as
// `duplicate` (re-delivery: a colliding unique write must be the idempotency marker); the permanent
// sets below fail at once; the rest (40001, 40P01, class 42 mid-deploy, connection loss) retry.
// BullMQ stores fixed messages; the logger gets type, codes, SQLSTATE. Handlers are idempotent on
// (tenantId, jobId): delivery is at least once.
import {
  accountOfQueue,
  isQueueName,
  JOB_CATALOGUE,
  JOB_ENVELOPE_VERSION,
  JOB_EVENT_TYPE,
  JOB_TYPES,
  jobDataSchema,
  jobEnvelopeSchema,
  jobRequestSchema,
  type JobEnvelope,
  type JobRequest,
  type JobType,
  type QueueName,
  queueKind,
  queueOfJob,
  SHARED_QUEUES,
} from '@spamkt/shared';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { DelayedError, type Job, RateLimitError, UnrecoverableError } from 'bullmq';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { abortTransaction, DbAccessError, sqlStateOf, type Tx, withTenant } from '../db/index.js';

/** Upper bound of a serialized envelope: jobs carry ids, not documents or media. */
export const MAX_JOB_PAYLOAD_BYTES = 16_384;

const MESSAGES = {
  JOB_INVALID: 'the job request is invalid',
  JOB_DB_FAILED: 'the job could not be written to the outbox',
  JOB_ID_CONFLICT: 'the fixed job id belongs to another job',
  JOB_ACCOUNT_FOREIGN: 'the Zalo account is not an account of the job tenant',
  JOB_ENVELOPE_INVALID: 'the job payload is not a valid job envelope',
  JOB_QUEUE_MISMATCH: 'the job does not belong to this queue',
  JOB_TYPE_UNKNOWN: 'no handler is registered for this job type and version',
  JOB_DATA_INVALID: 'the job data does not match its registered schema',
  JOB_HANDLER_FAILED: 'the job handler failed',
  JOB_HANDLER_REJECTED: 'the job handler rejected the job',
} as const;
export type JobErrorCode = keyof typeof MESSAGES;

/** A retryable job failure with a fixed message; its SQLSTATE is a code-only cause (logged). */
export class JobError extends Error {
  override readonly name = 'JobError';
  constructor(
    readonly code: JobErrorCode,
    sqlState?: string,
  ) {
    super(MESSAGES[code], sqlState ? { cause: { code: sqlState } } : undefined);
  }
}

/** A job that can never succeed: BullMQ fails it at once, without retries. */
export class JobRejectedError extends UnrecoverableError {
  constructor(readonly code: JobErrorCode) {
    super(MESSAGES[code]);
  }
}

type FixedJobError = JobError | JobRejectedError;

/** Whether channelAccountId is a Zalo account of tx's tenant (a read under RLS). */
export type AccountOwnership = (tx: Tx, channelAccountId: string) => Promise<boolean>;
declare const accountRefBrand: unique symbol;
/** A Zalo account proven to be the tenant's in one transaction (see the header). */
export type AccountRef = { readonly channelAccountId: string; readonly [accountRefBrand]: true };
const accountRefs = new WeakMap<object, Tx>();

/** Checks in tx that channelAccountId is the tenant's account; the ref is valid in tx only. */
export async function verifyAccount(tx: Tx, accountId: string, owns: AccountOwnership) {
  const id = z.uuid().safeParse(accountId).data?.toLowerCase();
  if (!id || !(await owns(tx, id))) throw new JobError('JOB_ACCOUNT_FOREIGN');
  const ref = Object.freeze({ channelAccountId: id }) as AccountRef;
  accountRefs.set(ref, tx);
  return ref;
}

export type EnqueueRequest = Omit<JobRequest, 'channelAccountId'>;
export interface EnqueueOptions {
  /** A caller-chosen job id (a UUID): enqueueing the same job (tenant, type, version, data) again,
   * while its outbox row exists, adds nothing (ON CONFLICT (id) DO NOTHING) and returns
   * enqueued: false; the relay's BullMQ jobId derives from it, so a redelivered copy is dropped
   * there too. An existing row of that id that is NOT the same job (another tenant's, invisible
   * under RLS, or another type or data) is JOB_ID_CONFLICT, never a silent drop. The conflict
   * check takes the row's speculative-insert lock until commit: call it in a short transaction of
   * its own, not inside a busy one. For deduplicated jobs only. */
  readonly jobId?: string;
}
/** Writes the job as an outbox event in the caller's transaction; returns its stable jobId, and
 * whether this call wrote it (false only for a repeated options.jobId). A send job's account comes
 * only from `account` (verifyAccount in this tx). */
export async function enqueue(
  tx: Tx,
  request: EnqueueRequest,
  account?: AccountRef,
  options: EnqueueOptions = {},
) {
  const fixed = options.jobId === undefined ? undefined : z.uuid().safeParse(options.jobId);
  if (fixed && !fixed.success) {
    await abortTransaction(tx);
    throw new JobError('JOB_INVALID');
  }
  const jobId = fixed?.data?.toLowerCase() ?? uuidv7();
  let tenantId: string;
  let payload: string;
  try {
    if (account !== undefined && accountRefs.get(account) !== tx) throw new Error();
    const parsed = jobRequestSchema.parse({ ...request, channelAccountId: undefined, ...account });
    tenantId = parsed.tenantId;
    payload = JSON.stringify({ ...parsed, jobId });
    if (Buffer.byteLength(payload) > MAX_JOB_PAYLOAD_BYTES) throw new Error();
  } catch {
    await abortTransaction(tx);
    throw new JobError('JOB_INVALID');
  }
  try {
    // A random v7 id never conflicts; a caller-chosen one is skipped when present (spa_app holds
    // SELECT on outbox_events, which a conflict target needs), then checked to be this very job.
    const skip = fixed ? sql`ON CONFLICT (id) DO NOTHING` : sql``;
    const written = await tx.execute(sql`
      INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
      VALUES (${jobId}::uuid, ${tenantId}::uuid, ${JOB_EVENT_TYPE}, ${JOB_ENVELOPE_VERSION},
              ${payload}::jsonb) ${skip}`);
    if (written.rowCount === 1) return { jobId, enqueued: true };
    const same = await tx.execute(sql`
      SELECT 1 FROM outbox_events
       WHERE id = ${jobId}::uuid AND tenant_id = ${tenantId}::uuid
         AND event_type = ${JOB_EVENT_TYPE} AND payload_version = ${JOB_ENVELOPE_VERSION}
         AND payload - 'jobId' = ${payload}::jsonb - 'jobId'`);
    if (same.rowCount === 1) return { jobId, enqueued: false };
  } catch (error) {
    if (error instanceof DbAccessError) throw error;
    const cause = (error as { cause?: unknown } | undefined)?.cause;
    if (cause instanceof DbAccessError) throw cause;
    throw new JobError('JOB_DB_FAILED', sqlStateOf(error)); // the driver error (SQL, params) is dropped
  }
  await abortTransaction(tx);
  throw new JobError('JOB_ID_CONFLICT');
}

export interface JobContext {
  readonly tenantId: string;
  readonly jobId: string; // the outbox event id, the same on every delivery
  readonly finalAttempt?: boolean; // BullMQ retry budget, not attachment download count
  readonly attempt?: number; // 1-based delivery number (attemptsMade + 1)
  readonly channelAccountId?: string; // a send job's account (the queue's, the tenant's)
  readonly addedAt?: number; // job.timestamp: when the job was added (ms since epoch)
}

/** One version of a job type's handler; its data is valid for the catalogue schema. */
export interface JobHandler {
  handle(tx: Tx, data: Record<string, unknown>, job: JobContext): Promise<void>;
}

export interface JobRunner {
  run(
    data: Record<string, unknown>,
    job: JobContext & {
      inTenant<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
      /** Moves the job back to delayed for `ms` (no attempt spent); never returns. */
      delay(ms: number): Promise<never>;
      /** Rate-limits the queue for `ms` (options.rateLimit) and requeues the job; never returns. */
      rateLimit(ms: number): Promise<never>;
    },
  ): Promise<void>;
}

/** Handlers by type, then catalogue version; keep a version's handler while its jobs may pend. */
export type JobHandlers = {
  readonly [T in JobType]?: Readonly<Record<number, JobHandler | JobRunner>>;
};

export interface JobProcessorOptions {
  /** Required for a send queue. Despite the name, the send processor (S2-14c) passes
   * `accountOfTenant` (any lifecycle), not the repository's active-only `accountBelongsToTenant`:
   * a removed account's queued messages must reach the runner and fail `channel_removed`. */
  readonly accountBelongsToTenant?: AccountOwnership;
  readonly unknownDelayMs?: number; // an unknown (type, version): retry delay and maximum age
  readonly unknownMaxAgeMs?: number;
  readonly rateLimit?: (ms: number) => Promise<unknown>; // the queue's worker.rateLimit
}

export type ProcessorJob = Pick<Job, 'data' | 'timestamp' | 'moveToDelayed'> &
  Partial<Pick<Job, 'attemptsMade' | 'opts'>>;

/** The job worker's log lines: declared fields only, the error as type + codes (errorFields). */
const JOB_LOG_SPEC = {
  service: 'jobs',
  messages: ['job.failed', 'job.delayed', 'job.duplicate'] as const,
  fields: {
    tenantId: 'tenantId',
    jobId: 'uuid',
    jobType: { oneOf: JOB_TYPES },
    jobVersion: { int: [1, 1_000] },
    queue: { oneOf: [...SHARED_QUEUES, 'send'] },
    channelAccountId: 'uuid',
    outcome: { oneOf: ['retry', 'failed', 'delayed', 'duplicate'] },
    code: 'code',
    err: 'err',
  },
} as const;
type JobLogFields = { [K in keyof typeof JOB_LOG_SPEC.fields]?: unknown };
export type JobLogger = ReturnType<typeof createJobLogger>;
type JobMessage = (typeof JOB_LOG_SPEC.messages)[number];
export const createJobLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<JobMessage, JobLogFields>(level, destination, JOB_LOG_SPEC);

/** SQLSTATEs that fail the same way on every attempt (invalid data, check/not-null violations).
 * Class 42 is not here: a missing table, column or grant can be a deploy ordering, so it retries. */
const DATA_SQLSTATES = new Set('22P02 22023 22001 22003 22007 22008 22012 23502 23514'.split(' '));
const PERMANENT_JOB_CODES = new Set<JobErrorCode>([
  'JOB_INVALID',
  'JOB_ACCOUNT_FOREIGN',
  'JOB_ID_CONFLICT',
]);
const PERMANENT_DB_CODES = new Set(['TENANT_ID_INVALID', 'TX_NESTED', 'TX_ABORTED', 'TX_TAMPERED']);

/** A handler failure as `duplicate` (23505), or the fixed error BullMQ gets. */
export function classify(error: unknown): FixedJobError | 'duplicate' {
  if (error instanceof JobRejectedError) return error;
  const sqlState = sqlStateOf(error);
  if (sqlState === '23505') return 'duplicate';
  const permanent =
    error instanceof UnrecoverableError ||
    (error instanceof JobError && PERMANENT_JOB_CODES.has(error.code)) ||
    (error instanceof DbAccessError && PERMANENT_DB_CODES.has(error.code)) ||
    (sqlState !== undefined && DATA_SQLSTATES.has(sqlState));
  return permanent
    ? new JobRejectedError('JOB_HANDLER_REJECTED')
    : new JobError('JOB_HANDLER_FAILED', sqlState);
}

const NO_ENVELOPE: Partial<JobEnvelope> = {};
const outcomeOf = (e: FixedJobError) => (e instanceof JobRejectedError ? 'failed' : 'retry');

/** The BullMQ processor of `queue` (see the header). */
export function jobProcessor(
  queue: QueueName,
  handlers: JobHandlers,
  logger: JobLogger,
  options: JobProcessorOptions = {},
): (job: ProcessorJob, token?: string) => Promise<void> {
  if (!isQueueName(queue)) throw new Error('unknown queue');
  const kind = queueKind(queue);
  const account = accountOfQueue(queue);
  const owns = options.accountBelongsToTenant;
  const registry = new Map<string, JobHandler | JobRunner>();
  for (const [type, versions] of Object.entries(handlers)) {
    if (JOB_CATALOGUE[type as JobType]?.queue !== kind) throw new Error('job type not of queue');
    for (const [version, handler] of Object.entries(versions ?? {})) {
      if (String(Number(version)) !== version || !jobDataSchema(type as JobType, +version)) {
        throw new Error('job version not in the catalogue');
      }
      registry.set(`${type}@${version}`, handler);
    }
  }
  if (account && !owns) throw new Error('a send queue requires accountBelongsToTenant');
  const delayMs = options.unknownDelayMs ?? 30_000;
  const maxAgeMs = options.unknownMaxAgeMs ?? 24 * 3_600_000;
  return async (job, token) => {
    const parsed = jobEnvelopeSchema.safeParse(job.data);
    const envelope = parsed.data;
    const { tenantId, jobId, type: jobType, version: jobVersion } = envelope ?? NO_ENVELOPE;
    const fields = { tenantId, jobId, jobType, jobVersion, queue: kind, channelAccountId: account };
    const fail = (error: FixedJobError): never => {
      logger.warn('job.failed', { ...fields, outcome: outcomeOf(error), code: error.code });
      throw error;
    };
    if (!envelope) return fail(new JobRejectedError('JOB_ENVELOPE_INVALID'));
    if (queueOfJob(envelope) !== queue) return fail(new JobRejectedError('JOB_QUEUE_MISMATCH'));
    const handler = registry.get(`${envelope.type}@${envelope.version}`);
    const schema = jobDataSchema(envelope.type, envelope.version);
    if (!handler || !schema) {
      if (Date.now() - job.timestamp > maxAgeMs)
        return fail(new JobRejectedError('JOB_TYPE_UNKNOWN'));
      await job.moveToDelayed(Date.now() + delayMs, token);
      logger.warn('job.delayed', { ...fields, outcome: 'delayed', code: 'JOB_TYPE_UNKNOWN' });
      throw new DelayedError();
    }
    const data = schema.safeParse(envelope.data);
    if (!data.success) return fail(new JobRejectedError('JOB_DATA_INVALID'));
    const context: JobContext = {
      tenantId: tenantId!,
      jobId: jobId!,
      channelAccountId: account,
      finalAttempt: (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1),
      attempt: (job.attemptsMade ?? 0) + 1,
      addedAt: job.timestamp,
    };
    const delay = async (ms: number): Promise<never> => {
      await job.moveToDelayed(Date.now() + ms, token);
      throw new DelayedError();
    };
    const rateLimit = async (ms: number): Promise<never> => {
      if (!options.rateLimit) return delay(ms);
      await options.rateLimit(ms);
      throw new RateLimitError();
    };
    try {
      if (!('handle' in handler)) {
        if (account) {
          let mine: boolean;
          try {
            mine = await withTenant(envelope.tenantId, (tx) => owns!(tx, account));
          } catch (error) {
            // A send job has attempts: 1, so a throw here would end it and leave its row `queued`
            // for good: a transient error delays the job instead (a permanent one still fails).
            if (classify(error) instanceof JobRejectedError) throw error;
            const code = 'JOB_OWNERSHIP_FAILED';
            logger.warn('job.delayed', { ...fields, outcome: 'delayed', code });
            return await delay(delayMs);
          }
          if (!mine) throw new JobRejectedError('JOB_ACCOUNT_FOREIGN');
        }
        await handler.run(data.data as Record<string, unknown>, {
          ...context,
          inTenant: (fn) => withTenant(envelope.tenantId, fn),
          delay,
          rateLimit,
        });
      } else
        await withTenant(envelope.tenantId, async (tx) => {
          if (account && !(await owns!(tx, account)))
            throw new JobRejectedError('JOB_ACCOUNT_FOREIGN');
          await handler.handle(tx, data.data as Record<string, unknown>, context);
        });
    } catch (error) {
      if (error instanceof DelayedError || error instanceof RateLimitError) throw error;
      const fixed = classify(error);
      if (fixed === 'duplicate') {
        logger.warn('job.duplicate', { ...fields, outcome: 'duplicate', err: error });
        return;
      }
      const outcome = outcomeOf(fixed);
      logger.error('job.failed', { ...fields, outcome, code: fixed.code, err: error });
      throw fixed;
    }
  };
}
