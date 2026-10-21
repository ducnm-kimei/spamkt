// Background jobs (CLAUDE.md invariants 1, 4 and 6, S0-08b; owner decision 1(a), 21/10).
//
//   await withTenant(tenantId, async (tx) => {
//     ...business write...
//     await enqueue(tx, { tenantId, type: 'media.download', version: 1, data: { messageId } });
//   });
//
// enqueue never talks to Redis: it writes a `queue.job` outbox event in the caller's transaction, so
// the job exists exactly when the business change commits (rollback leaves neither). The relay
// (S0-08c) adds committed events to the queue the catalogue (@spamkt/shared queueOfJob) names. One
// explicit-column INSERT, as spa_app may insert only those columns (migration 0003); the RLS WITH
// CHECK of outbox_events compares tenant_id (the request's tenantId) with the transaction's
// app.tenant_id: another tenant's job fails (42501) and aborts the transaction, so a caller
// swallowing the error cannot commit. An invalid request aborts the transaction too, then throws.
//
// jobProcessor(queue, handlers, logger) is the BullMQ processor of one catalogue queue. Before any
// database work it validates the envelope (ids lowercased), checks that the job belongs to this
// queue (its type's queue kind; for a send queue, its channelAccountId), finds the handler for
// (type, version) and validates its data; then it runs the handler inside
// withTenant(envelope.tenantId). An unknown (type, version) is retried, not failed: during a
// rolling deploy an older worker can meet a newer version, and a newer worker keeps the handlers of
// older versions still pending. Failures are classified: invalid jobs and deterministic handler
// errors (UnrecoverableError, JobError JOB_INVALID, SQLSTATE classes 22/23/42) fail at once;
// anything else (serialization 40001, deadlock 40P01, connection loss, unknown) is retried under the
// job's attempts. BullMQ stores the thrown message in Redis, so it is always a fixed one; the
// original error is logged through the allowlist logger (type, codes, SQLSTATE; never its text).
// Delivery is at least once: handlers make their effect idempotent on (tenantId, jobId).
import {
  isQueueName,
  JOB_CATALOGUE,
  JOB_ENVELOPE_VERSION,
  JOB_EVENT_TYPE,
  JOB_TYPES,
  jobEnvelopeSchema,
  jobRequestSchema,
  type JobRequest,
  type JobType,
  type QueueName,
  queueOfJob,
  SHARED_QUEUES,
} from '@spamkt/shared';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { UnrecoverableError } from 'bullmq';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { z } from 'zod';
import { abortTransaction, DbAccessError, sqlStateOf, type Tx, withTenant } from '../db/index.js';

/** Upper bound of a serialized envelope: jobs carry ids, not documents or media. */
export const MAX_JOB_PAYLOAD_BYTES = 16_384;

const MESSAGES = {
  JOB_INVALID: 'the job request is invalid',
  JOB_DB_FAILED: 'the job could not be written to the outbox',
  JOB_ENVELOPE_INVALID: 'the job payload is not a valid job envelope',
  JOB_QUEUE_MISMATCH: 'the job does not belong to this queue',
  JOB_TYPE_UNKNOWN: 'no handler is registered for this job type and version',
  JOB_DATA_INVALID: 'the job data does not match its registered schema',
  JOB_HANDLER_FAILED: 'the job handler failed',
  JOB_HANDLER_REJECTED: 'the job handler rejected the job',
} as const;
export type JobErrorCode = keyof typeof MESSAGES;

/** A job failure with a fixed message; retried under the job's attempts unless deterministic. */
export class JobError extends Error {
  override readonly name = 'JobError';
  constructor(
    readonly code: JobErrorCode,
    readonly sqlState?: string,
  ) {
    super(MESSAGES[code]);
  }
}

/** A job that can never succeed: BullMQ fails it at once, without retries. */
export class JobRejectedError extends UnrecoverableError {
  constructor(readonly code: JobErrorCode) {
    super(MESSAGES[code]);
  }
}

/** What a processor throws to BullMQ: a fixed message, retryable or not. */
type FixedJobError = JobError | JobRejectedError;

/** Writes the job as an outbox event in the caller's transaction; returns its stable jobId. */
export async function enqueue(tx: Tx, request: JobRequest): Promise<{ jobId: string }> {
  const jobId = uuidv7();
  let tenantId: string;
  let payload: string;
  try {
    const parsed = jobRequestSchema.parse(request);
    tenantId = parsed.tenantId;
    // The envelope as stored is the envelope a processor accepts (no undefined, no class instance).
    payload = JSON.stringify({ ...parsed, jobId });
    const stored = jobEnvelopeSchema.safeParse(JSON.parse(payload));
    if (!stored.success || Buffer.byteLength(payload) > MAX_JOB_PAYLOAD_BYTES) throw new Error();
  } catch {
    await abortTransaction(tx);
    throw new JobError('JOB_INVALID');
  }
  try {
    await tx.execute(sql`
      INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
      VALUES (${jobId}::uuid, ${tenantId}::uuid, ${JOB_EVENT_TYPE}, ${JOB_ENVELOPE_VERSION},
              ${payload}::jsonb)`);
  } catch (error) {
    if (error instanceof DbAccessError) throw error;
    const cause = (error as { cause?: unknown } | undefined)?.cause;
    if (cause instanceof DbAccessError) throw cause;
    throw new JobError('JOB_DB_FAILED', sqlStateOf(error)); // the driver error (SQL, params) is dropped
  }
  return { jobId };
}

export interface JobContext {
  readonly tenantId: string;
  /** The outbox event id: the same on every delivery of this job (idempotency key with tenantId). */
  readonly jobId: string;
  /** A send job's Zalo account (the queue's), else undefined. */
  readonly channelAccountId?: string;
}

/** One version of a job type's handler; its data schema is checked before its transaction opens. */
export interface JobHandler<S extends z.ZodType = z.ZodType> {
  readonly schema: S;
  handle(tx: Tx, data: z.infer<S>, job: JobContext): Promise<void>;
}

/** Keeps the handler's data type tied to its schema. */
export const defineJobHandler = <S extends z.ZodType>(handler: JobHandler<S>): JobHandler<S> =>
  handler;

/** Handlers by job type, then by data version: `{ 'media.download': { 1: v1, 2: v2 } }`. Keep a
 * version's handler while jobs of that version may still be pending. */
export type JobHandlers = { readonly [T in JobType]?: Readonly<Record<number, JobHandler>> };

/** The job worker's log lines: declared fields only, the error as type + codes (errorFields). */
const JOB_LOG_SPEC = {
  service: 'jobs',
  messages: ['job.failed'] as const,
  fields: {
    tenantId: 'tenantId',
    jobId: 'uuid',
    jobType: { oneOf: JOB_TYPES },
    jobVersion: { int: [1, 1_000] },
    queue: { oneOf: [...SHARED_QUEUES, 'send'] },
    channelAccountId: 'uuid',
    outcome: { oneOf: ['retry', 'failed'] },
    code: 'code',
    err: 'err',
  },
} as const;
interface JobLogFields {
  tenantId?: string;
  jobId?: string;
  jobType?: string;
  jobVersion?: number;
  queue?: string;
  channelAccountId?: string;
  outcome?: 'retry' | 'failed';
  code?: string;
  err?: unknown;
}
export type JobLogger = ReturnType<typeof createJobLogger>;
export const createJobLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<'job.failed', JobLogFields>(level, destination, JOB_LOG_SPEC);

/** SQLSTATE classes that fail the same way on every attempt: data exception, integrity constraint,
 * syntax error or access rule (RLS included). */
const DETERMINISTIC_SQL_CLASSES = new Set(['22', '23', '42']);
/** Handler JobErrors that a retry cannot fix (a handler enqueueing an invalid follow-up job). */
const DETERMINISTIC_JOB_CODES = new Set<JobErrorCode>(['JOB_INVALID']);
const DETERMINISTIC_DB_CODES = new Set<string>(['TENANT_ID_INVALID', 'TX_NESTED']);

/** The fixed error BullMQ gets for a handler failure: permanent or retryable. */
function classify(error: unknown): FixedJobError {
  if (error instanceof JobRejectedError) return error;
  const sqlState = error instanceof JobError ? error.sqlState : sqlStateOf(error);
  const permanent =
    error instanceof UnrecoverableError ||
    (error instanceof JobError && DETERMINISTIC_JOB_CODES.has(error.code)) ||
    (error instanceof DbAccessError && DETERMINISTIC_DB_CODES.has(error.code)) ||
    (sqlState !== undefined && DETERMINISTIC_SQL_CLASSES.has(sqlState.slice(0, 2)));
  return permanent
    ? new JobRejectedError('JOB_HANDLER_REJECTED')
    : new JobError('JOB_HANDLER_FAILED', sqlState);
}

/** The BullMQ processor of `queue` (see the header). */
export function jobProcessor(
  queue: QueueName,
  handlers: JobHandlers,
  logger: JobLogger,
): (job: { data: unknown }) => Promise<void> {
  if (!isQueueName(queue)) throw new Error('unknown queue');
  const kind = queue.startsWith('send-') ? 'send' : queue;
  const registry = new Map<string, JobHandler>();
  for (const [type, versions] of Object.entries(handlers)) {
    if (JOB_CATALOGUE[type as JobType] !== kind) throw new Error('job type not of this queue');
    for (const [version, handler] of Object.entries(versions ?? {})) {
      if (!/^[1-9]\d{0,3}$/.test(version) || Number(version) > 1_000) {
        throw new Error('invalid job version');
      }
      registry.set(`${type}@${version}`, handler);
    }
  }
  return async (job) => {
    const parsed = jobEnvelopeSchema.safeParse(job.data);
    const envelope = parsed.success ? parsed.data : undefined;
    const fields = logFields(envelope, queue);
    const fail = (error: FixedJobError): never => {
      const outcome = error instanceof JobRejectedError ? 'failed' : 'retry';
      logger.warn('job.failed', { ...fields, outcome, code: error.code });
      throw error;
    };
    if (!envelope) return fail(new JobRejectedError('JOB_ENVELOPE_INVALID'));
    if (queueOfJob(envelope) !== queue) return fail(new JobRejectedError('JOB_QUEUE_MISMATCH'));
    const handler = registry.get(`${envelope.type}@${envelope.version}`);
    if (!handler) return fail(new JobError('JOB_TYPE_UNKNOWN')); // retried: rolling deploy
    const data = handler.schema.safeParse(envelope.data);
    if (!data.success) return fail(new JobRejectedError('JOB_DATA_INVALID'));
    const { tenantId, jobId, channelAccountId } = envelope;
    const context: JobContext = { tenantId, jobId, channelAccountId };
    try {
      await withTenant(tenantId, (tx) => handler.handle(tx, data.data, context));
    } catch (error) {
      const fixed = classify(error);
      const outcome = fixed instanceof JobRejectedError ? 'failed' : 'retry';
      logger.error('job.failed', { ...fields, outcome, code: fixed.code, err: error });
      throw fixed;
    }
  };
}

function logFields(
  envelope: z.output<typeof jobEnvelopeSchema> | undefined,
  queue: QueueName,
): JobLogFields {
  return {
    tenantId: envelope?.tenantId,
    jobId: envelope?.jobId,
    jobType: envelope?.type,
    jobVersion: envelope?.version,
    queue: queue.startsWith('send-') ? 'send' : queue,
    channelAccountId: queue.startsWith('send-') ? queue.slice(5) : undefined,
  };
}
