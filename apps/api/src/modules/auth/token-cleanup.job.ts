// The auth.token_cleanup job (S1-06e; CLAUDE.md invariant 1). Event-driven and per tenant: there is
// no scan over tenants and no spa_platform in the worker. A tenant without logins accrues no new
// tokens, so it needs no cleanup.
//
// Requesting it: enqueueTokenCleanup(tenantId) opens its OWN short withTenant transaction and writes
// the job with a deterministic id, a UUID v5 of (tenant, the DATABASE clock's current UTC hour): at
// most one job per tenant per hour reaches the outbox (a repeat adds nothing) and the relay's BullMQ
// job id drops any redelivery. S1-07f calls it best-effort AFTER the login / refresh transaction
// has committed, never inside it (the fixed id's conflict check would hold a lock that serializes
// concurrent logins of the tenant until that transaction ends); a failure is logged and ignored,
// the next login of the hour retries. withTenant refuses to nest (TX_NESTED), which enforces it.
//
// Running it: the handler makes one bounded cleanupExpiredTokens pass in withTenant(envelope tenant)
// as spa_app (jobProcessor), then one bounded sweep of the sessions a tenant suspension voided
// (tenant-suspension.consumer.ts: the durable path behind the lossy pub/sub message). When a batch was full it enqueues a continuation in the same
// transaction, whose id derives from its parent's job id: a redelivered parent finds its
// continuation already written (enqueued: false), so a chain never forks. Deletes are idempotent.
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import { withTenant } from '../../platform/db/index.js';
import { enqueue, type JobHandlers } from '../../platform/queue/index.js';
import { revokeCutOffSessions, SESSION_SWEEP_BATCH } from './tenant-suspension.consumer.js';
import { cleanupExpiredTokens } from './token-cleanup.repository.js';

export const TOKEN_CLEANUP_JOB = 'auth.token_cleanup';
/** Rows per statement per job. */
export const TOKEN_CLEANUP_BATCH = 500;
// Namespace of the deterministic job ids (UUID v5); fixed forever.
const JOB_ID_NAMESPACE = '6f1c2b8e-5d3a-4c1e-9b7f-2a4d6e8c0b13';

/** The job id of tenantId's cleanup for the UTC hour starting at `hourStart` (epoch seconds). */
export function tokenCleanupJobId(tenantId: string, hourStart: number): string {
  return uuidv5(`${tenantId.toLowerCase()}/${hourStart}`, JOB_ID_NAMESPACE);
}

/** The id of the continuation of job `parentJobId`. */
export function tokenCleanupContinuationId(parentJobId: string): string {
  return uuidv5(`${parentJobId.toLowerCase()}/next`, JOB_ID_NAMESPACE);
}

const request = (tenantId: string) =>
  ({ tenantId, type: TOKEN_CLEANUP_JOB, version: 1, data: {} }) as const;

/** Enqueues this hour's cleanup of tenantId in a transaction of its own (see the header); returns
 * whether this call wrote it. Call it outside any transaction, after the triggering commit. */
export async function enqueueTokenCleanup(tenantId: string): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ hour: number }>(
      sql`SELECT extract(epoch FROM date_trunc('hour', now()))::bigint::float8 AS hour`,
    );
    const jobId = tokenCleanupJobId(tenantId, rows[0]!.hour);
    return (await enqueue(tx, request(tenantId), undefined, { jobId })).enqueued;
  });
}

/** The handlers of the maintenance queue (worker.module.ts registers the default batch). */
export function tokenCleanupHandlers(batch = TOKEN_CLEANUP_BATCH): JobHandlers {
  return {
    [TOKEN_CLEANUP_JOB]: {
      1: {
        async handle(tx, _data, job) {
          const result = await cleanupExpiredTokens(tx, { batch });
          // Durable reconciliation of a suspension whose pub/sub message was lost (S1-16m).
          const swept = await revokeCutOffSessions(tx, Math.min(batch, SESSION_SWEEP_BATCH));
          if (!result.more && !swept.more) return;
          const jobId = tokenCleanupContinuationId(job.jobId);
          await enqueue(tx, request(job.tenantId), undefined, { jobId });
        },
      },
    },
  };
}
export const TOKEN_CLEANUP_HANDLERS: JobHandlers = tokenCleanupHandlers();
