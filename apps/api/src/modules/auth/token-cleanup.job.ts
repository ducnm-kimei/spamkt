// The auth.token_cleanup job (S1-06e; CLAUDE.md invariant 1). Event-driven and per tenant: there is
// no scan over tenants and no spa_platform in the worker. Whoever creates or rotates sessions in a
// tenant (login and refresh, S1-07f) calls enqueueTokenCleanup(tx) in that same transaction; the
// job id is derived from (tenant, UTC hour), so at most one cleanup per tenant per hour is written
// to the outbox (a repeat in the hour adds nothing) and the relay's BullMQ job id deduplicates any
// redelivery. A tenant without logins accrues no new tokens, so it needs no cleanup.
//
// The handler runs in withTenant(envelope.tenantId) as spa_app (jobProcessor) and makes one bounded
// cleanupExpiredTokens pass; when a batch was full it enqueues a continuation (a fresh job id) in
// the same transaction, so a large backlog drains in bounded steps. Redelivery is harmless: the
// deletes are idempotent.
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue, type JobHandlers } from '../../platform/queue/index.js';
import { cleanupExpiredTokens } from './token-cleanup.repository.js';

export const TOKEN_CLEANUP_JOB = 'auth.token_cleanup';
/** Rows per table per job. */
export const TOKEN_CLEANUP_BATCH = 500;
// Namespace of the deterministic job ids (UUID v5 of `<tenant>/<UTC hour>`); fixed forever.
const JOB_ID_NAMESPACE = '6f1c2b8e-5d3a-4c1e-9b7f-2a4d6e8c0b13';
const HOUR_MS = 3_600_000;

/** The job id of tenantId's cleanup for the UTC hour containing `at`. */
export function tokenCleanupJobId(tenantId: string, at: Date): string {
  const hour = Math.floor(at.getTime() / HOUR_MS);
  return uuidv5(`${tenantId.toLowerCase()}/${hour}`, JOB_ID_NAMESPACE);
}

/** Current tenant of tx (the withTenant context). */
async function tenantOf(tx: Tx): Promise<string> {
  // app.tenant_id is set by withTenant; without it this fails (42704), as every tenant query does.
  const { rows } = await tx.execute<{ t: string }>(
    sql`SELECT current_setting('app.tenant_id') AS t`,
  );
  return rows[0]!.t;
}

/** Enqueues this hour's cleanup of tx's tenant, in tx; returns whether this call wrote it. */
export async function enqueueTokenCleanup(tx: Tx, at: Date = new Date()): Promise<boolean> {
  const tenantId = await tenantOf(tx);
  const jobId = tokenCleanupJobId(tenantId, at);
  const { enqueued } = await enqueue(
    tx,
    { tenantId, type: TOKEN_CLEANUP_JOB, version: 1, data: {} },
    undefined,
    { jobId },
  );
  return enqueued;
}

/** The handlers of the maintenance queue (worker.module.ts registers them). */
export const TOKEN_CLEANUP_HANDLERS: JobHandlers = {
  [TOKEN_CLEANUP_JOB]: {
    1: {
      async handle(tx, _data, job) {
        const result = await cleanupExpiredTokens(tx, { batch: TOKEN_CLEANUP_BATCH });
        if (result.more) {
          await enqueue(tx, {
            tenantId: job.tenantId,
            type: TOKEN_CLEANUP_JOB,
            version: 1,
            data: {},
          });
        }
      },
    },
  },
};
