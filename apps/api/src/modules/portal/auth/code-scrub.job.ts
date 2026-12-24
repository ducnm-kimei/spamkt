// S24-03a1; erd.md §18; CLAUDE.md invariants 1 and 7. portal.code_scrub v1: nulls the stored counter
// code (`code_enc`) of one customer_verification_codes row once the code has expired. The database
// trigger `code_scrub` (migration 0113) already nulls it on consume / invalidate / 5th failed
// attempt; this job covers the code that is simply never used. The job envelope's tenant scopes every
// read (RLS): an id of another tenant is simply absent. Idempotent: no row or no stored code returns,
// and the fixed job id (tenant + code) makes arming twice a single outbox row.
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import { enqueue, type JobHandlers, type JobRunner } from '../../../platform/queue/index.js';

type RunnerJob = Parameters<JobRunner['run']>[1];

export const CODE_SCRUB_JOB = 'portal.code_scrub' as const;

/** Arms the scrub of one code in the transaction that stores `code_enc`. */
export function armCodeScrub(tx: Tx, tenantId: string, codeId: string): Promise<unknown> {
  return enqueue(tx, { tenantId, type: CODE_SCRUB_JOB, version: 1, data: { codeId } }, undefined, {
    jobId: uuidv5(`${tenantId.toLowerCase()}/portal-code-scrub/${codeId}`, uuidv5.URL),
  });
}

export async function runCodeScrub(
  data: Record<string, unknown>,
  job: RunnerJob,
  now: () => number = Date.now,
): Promise<void> {
  const codeId = String(data.codeId);
  const row = await job.inTenant(async (tx) => {
    const { rows } = await tx.execute<{ expiresMs: string }>(
      sql`SELECT (extract(epoch FROM expires_at) * 1000)::bigint::text AS "expiresMs"
        FROM customer_verification_codes WHERE id = ${codeId}::uuid AND code_enc IS NOT NULL`,
    );
    return rows[0];
  });
  if (row === undefined) return;
  const wait = Number(row.expiresMs) - now();
  // Outside the transaction: a waiting job never holds a connection.
  if (wait > 0) return void (await job.delay(wait + 1000));
  await job.inTenant((tx) =>
    tx.execute(
      sql`UPDATE customer_verification_codes SET code_enc = NULL, updated_at = now()
        WHERE id = ${codeId}::uuid AND code_enc IS NOT NULL`,
    ),
  );
}

export const CODE_SCRUB_HANDLERS: JobHandlers = {
  'portal.code_scrub': { 1: { run: (data, job) => runCodeScrub(data, job) } },
};
