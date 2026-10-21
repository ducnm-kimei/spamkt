// Tenant background jobs (CLAUDE.md invariants 1 and 4, S0-08b).
//
//   await withTenant(tenantId, async (tx) => {
//     ...business write...
//     await enqueue(tx, { tenantId, type: 'media.download', version: 1, data: { messageId } });
//   });
//
// enqueue never talks to Redis: it writes a `queue.job` outbox event in the caller's transaction, so
// the job exists exactly when the business change commits (rollback leaves neither). The relay
// (S0-08c) later adds committed events to BullMQ. One explicit-column INSERT, as spa_app may insert
// only those columns (migration 0003). tenant_id is the payload's tenantId and the RLS WITH CHECK
// of outbox_events compares it with the transaction's app.tenant_id in the same statement: a
// mismatch fails (42501) and aborts the transaction, so a caller swallowing the error cannot commit.
// An invalid request first aborts the transaction too (like AuditWriter), then throws JobError.
//
// tenantJobProcessor(tenantId, handlers) is the BullMQ processor of ONE tenant's queue (prefix
// t:<tenantId>, tenantQueueOptions). Before any database work it validates the envelope, refuses a
// job of another tenant, finds the handler registered for (type, version) and validates its data;
// then it runs the handler inside withTenant(tenantId). Delivery is at least once (a crash between
// the effect and BullMQ's ack, a relay replay): handlers make their effect idempotent on
// (tenantId, jobId), e.g. a unique key or a conditional update; BullMQ job ids are not that.
// Errors carry fixed messages and codes only (BullMQ stores the message in Redis): never the
// payload, SQL or a driver message.
import { UnrecoverableError } from 'bullmq';
import { sql } from 'drizzle-orm';
import {
  JOB_ENVELOPE_VERSION,
  JOB_EVENT_TYPE,
  jobEnvelopeSchema,
  jobRequestSchema,
  jobTypeSchema,
  type JobRequest,
  tenantQueuePrefix,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import type { z } from 'zod';
import {
  type ApiRedisConfig,
  type RedisConnectionOptions,
  redisOptions,
} from '../config/config.module.js';
import { DbAccessError, sqlStateOf, tenantIdSchema, type Tx, withTenant } from '../db/index.js';

/** Upper bound of a serialized envelope: jobs carry ids, not documents or media. */
export const MAX_JOB_PAYLOAD_BYTES = 16_384;

const MESSAGES = {
  JOB_INVALID: 'the job request is invalid',
  JOB_DB_FAILED: 'the job could not be written to the outbox',
  JOB_ENVELOPE_INVALID: 'the job payload is not a valid job envelope',
  JOB_TENANT_MISMATCH: 'the job belongs to another tenant than its queue',
  JOB_TYPE_UNKNOWN: 'no handler is registered for this job type and version',
  JOB_DATA_INVALID: 'the job data does not match its registered schema',
  JOB_HANDLER_FAILED: 'the job handler failed',
} as const;
export type JobErrorCode = keyof typeof MESSAGES;

/** A retryable failure (BullMQ applies the job's attempts). */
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

/** Writes the job as an outbox event in the caller's transaction; returns its stable jobId. */
export async function enqueue(tx: Tx, request: JobRequest): Promise<{ jobId: string }> {
  const jobId = uuidv7();
  let payload: string;
  try {
    const parsed = jobRequestSchema.parse(request);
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
      VALUES (${jobId}::uuid, (${payload}::jsonb ->> 'tenantId')::uuid, ${JOB_EVENT_TYPE},
              ${JOB_ENVELOPE_VERSION}, ${payload}::jsonb)`);
  } catch (error) {
    if (error instanceof DbAccessError) throw error;
    const cause = (error as { cause?: unknown } | undefined)?.cause;
    if (cause instanceof DbAccessError) throw cause;
    throw new JobError('JOB_DB_FAILED', sqlStateOf(error)); // the driver error (SQL, params) is dropped
  }
  return { jobId };
}

/** Puts the caller's transaction in the aborted state; it can then only roll back. */
async function abortTransaction(tx: Tx): Promise<void> {
  try {
    await tx.execute(
      sql.raw(`DO $$ BEGIN RAISE EXCEPTION 'job request invalid' USING ERRCODE = 'P0001'; END $$`),
    );
  } catch {
    // Expected (P0001), or the tx was already aborted or settled: the JobError follows either way.
  }
}

export interface JobContext {
  readonly tenantId: string;
  /** The outbox event id: the same on every delivery of this job (idempotency key with tenantId). */
  readonly jobId: string;
}

/** One job type's handler; its data schema is checked before the handler's transaction opens. */
export interface JobHandler<S extends z.ZodType = z.ZodType> {
  readonly version: number;
  readonly schema: S;
  handle(tx: Tx, data: z.infer<S>, job: JobContext): Promise<void>;
}

/** Keeps the handler's data type tied to its schema. */
export const defineJobHandler = <S extends z.ZodType>(handler: JobHandler<S>): JobHandler<S> =>
  handler;

/** Handlers by job type. */
export type JobHandlers = Readonly<Record<string, JobHandler>>;

/** The BullMQ processor of tenantId's queue (see the header). */
export function tenantJobProcessor(
  tenantId: string,
  handlers: JobHandlers,
): (job: { data: unknown }) => Promise<void> {
  const trusted = tenantIdSchema.parse(tenantId);
  const registry = new Map(Object.entries(handlers));
  for (const type of registry.keys()) jobTypeSchema.parse(type);
  return async (job) => {
    const parsed = jobEnvelopeSchema.safeParse(job.data);
    if (!parsed.success) throw new JobRejectedError('JOB_ENVELOPE_INVALID');
    const envelope = parsed.data;
    if (envelope.tenantId !== trusted) throw new JobRejectedError('JOB_TENANT_MISMATCH');
    const handler = registry.get(envelope.type);
    // Retryable: during a rolling deploy an older worker may meet a newer job version.
    if (handler?.version !== envelope.version) throw new JobError('JOB_TYPE_UNKNOWN');
    const data = handler.schema.safeParse(envelope.data);
    if (!data.success) throw new JobRejectedError('JOB_DATA_INVALID');
    const context: JobContext = { tenantId: trusted, jobId: envelope.jobId };
    try {
      await withTenant(trusted, (tx) => handler.handle(tx, data.data, context));
    } catch (error) {
      if (error instanceof DbAccessError || error instanceof JobError) throw error;
      throw new JobError('JOB_HANDLER_FAILED', sqlStateOf(error));
    }
  };
}

/** Queue/Worker options binding them to tenantId's keys only (prefix t:<tenantId>). */
export function tenantQueueOptions(
  tenantId: string,
  redis: ApiRedisConfig,
): { prefix: string; connection: RedisConnectionOptions } {
  return { prefix: tenantQueuePrefix(tenantId), connection: redisOptions(redis) };
}
