import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import { withTenant } from '../../platform/db/index.js';
import { enqueue, type JobHandlers } from '../../platform/queue/index.js';
import { deleteExpiredHolds } from './hold.repository.js';

export const HOLD_CLEANUP_JOB = 'booking.hold_cleanup';
export const HOLD_CLEANUP_BATCH = 500;
const NAMESPACE = '6f1c2b8e-5d3a-4c1e-9b7f-2a4d6e8c0b13';
export const holdCleanupJobId = (tenantId: string, bucket: number) =>
  uuidv5(`${tenantId.toLowerCase()}/${bucket}`, NAMESPACE);
const request = (tenantId: string) =>
  ({ tenantId, type: HOLD_CLEANUP_JOB, version: 1, data: {} }) as const;

export async function enqueueHoldCleanup(tenantId: string): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const bucket = (
      await tx.execute<{ bucket: number }>(
        sql`SELECT floor(extract(epoch FROM clock_timestamp())/300)::bigint::float8 AS bucket`,
      )
    ).rows[0]!.bucket;
    try {
      return (
        await enqueue(tx, request(tenantId), undefined, {
          jobId: holdCleanupJobId(tenantId, bucket),
        })
      ).enqueued;
    } catch (error) {
      // Cleanup scheduling is best-effort after the hold transaction commits.
      if ((error as { code?: string }).code === 'JOB_INVALID') return false;
      throw error;
    }
  });
}

export function holdCleanupHandlers(batch = HOLD_CLEANUP_BATCH): JobHandlers {
  return {
    [HOLD_CLEANUP_JOB]: {
      1: {
        async handle(tx, _data, job) {
          const result = await deleteExpiredHolds(tx, batch);
          if (result.more) {
            const { tenantId, jobId } = job;
            await enqueue(tx, request(tenantId), undefined, {
              jobId: uuidv5(`${jobId.toLowerCase()}/next`, NAMESPACE),
            });
          }
        },
      },
    },
  };
}
export const HOLD_CLEANUP_HANDLERS = holdCleanupHandlers();
