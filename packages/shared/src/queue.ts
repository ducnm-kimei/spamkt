// Background job contracts (CLAUDE.md invariants 1 and 4, S0-08). A job is born as an outbox event
// (`queue.job`) written in the business transaction, then relayed to BullMQ (S0-08c). Every job
// carries its tenant: a worker binds to one tenant's queue (Redis prefix `t:<tenantId>`) and runs
// the handler inside withTenant(tenantId). The envelope is the whole job payload; nothing else
// (queue name, Redis key, BullMQ options) comes from data.
import { z } from 'zod';

/** Outbox event type of a job, and the version of the envelope stored in its payload. */
export const JOB_EVENT_TYPE = 'queue.job';
export const JOB_ENVELOPE_VERSION = 1;

/** The one logical BullMQ queue name inside each tenant's prefix (BullMQ forbids ':' in names). */
export const TENANT_QUEUE_NAME = 'jobs';

/** Job type: dotted lowercase segments, the same format as outbox event types (`media.download`). */
export const jobTypeSchema = z
  .string()
  .max(100)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);

/** What enqueue accepts: the job without its id (enqueue assigns a UUID v7). */
export const jobRequestSchema = z.strictObject({
  tenantId: z.uuid(),
  type: jobTypeSchema,
  /** Version of this job type's data schema; a processor only runs the version it registered. */
  version: z.int().positive().max(1_000),
  data: z.record(z.string(), z.unknown()),
});
export type JobRequest = z.infer<typeof jobRequestSchema>;

/** The job payload in the outbox and in BullMQ. jobId is the outbox event id: stable across
 * redeliveries, so handlers make their effect idempotent on (tenantId, jobId). */
export const jobEnvelopeSchema = jobRequestSchema.extend({ jobId: z.uuid() });
export type JobEnvelope = z.infer<typeof jobEnvelopeSchema>;

/** BullMQ key prefix of a tenant's queues: every key of that tenant's jobs starts with it. */
export function tenantQueuePrefix(tenantId: string): string {
  return `t:${z.uuid().parse(tenantId)}`;
}
