// S26-02b (CLAUDE.md invariants 1, 4): arms the avatar fetch job for a tenant. Armed from status
// ingest (connect, liveness probe) and from a saved profile avatar source; one job per tenant per
// bucket (a fixed jobId). Arming is best effort: it runs under its own savepoint and any failure
// is swallowed, so it can never affect the status, message or lookup that called it. The job
// itself finds the due rows; nothing about a URL, uid or key travels in the payload or a log.
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue } from '../../platform/queue/index.js';

export const AVATAR_FETCH_JOB = 'channel.avatar_fetch';
/** One armed fetch per tenant per bucket. */
export const AVATAR_FETCH_BUCKET_MS = 600_000;
const NAMESPACE = '8e1c5a52-3f0b-4d57-9a76-6b1c2d3e4f50';

export async function enqueueAvatarFetch(tx: Tx, tenantId: string): Promise<void> {
  const bucket = Math.floor(Date.now() / AVATAR_FETCH_BUCKET_MS);
  await enqueue(tx, { tenantId, type: AVATAR_FETCH_JOB, version: 1, data: {} }, undefined, {
    jobId: uuidv5(`${tenantId.toLowerCase()}/${bucket}`, NAMESPACE),
  });
}

/** Arms one fetch for the tenant when `accountId` has an avatar waiting (a source URL, pending,
 * not backed off). Never throws. */
export async function armAvatarFetch(tx: Tx, tenantId: string, accountId: string): Promise<void> {
  await tx.execute(sql`SAVEPOINT avatar_arm`);
  try {
    const due = await tx.execute(sql`SELECT 1 FROM channel_avatars v
      WHERE v.channel_account_id = ${accountId} AND v.source_url IS NOT NULL
        AND v.status = 'pending' AND (v.next_attempt_at IS NULL OR v.next_attempt_at <= now())
      LIMIT 1`);
    if (due.rows.length) await enqueueAvatarFetch(tx, tenantId);
    await tx.execute(sql`RELEASE SAVEPOINT avatar_arm`);
  } catch {
    await tx.execute(sql`ROLLBACK TO SAVEPOINT avatar_arm`);
    await tx.execute(sql`RELEASE SAVEPOINT avatar_arm`);
  }
}

export const AVATAR_BACKFILL_JOB = 'channel.avatar_backfill';
/** One armed backfill per tenant per bucket (a connect or probe inside the bucket adds nothing). */
export const AVATAR_BACKFILL_BUCKET_MS = 1_800_000;
const BACKFILL_NAMESPACE = 'c2a4e6f8-1b3d-4f5a-8c7e-9d0b2a4c6e8f';

/** S26-02d: arms the quota-bounded backfill for the tenant (best effort, own savepoint, never
 * throws). The job decides what is due; nothing but the tenant travels in the payload. */
export async function armAvatarBackfill(tx: Tx, tenantId: string): Promise<void> {
  await tx.execute(sql`SAVEPOINT avatar_bf_arm`);
  try {
    const bucket = Math.floor(Date.now() / AVATAR_BACKFILL_BUCKET_MS);
    await enqueue(tx, { tenantId, type: AVATAR_BACKFILL_JOB, version: 1, data: {} }, undefined, {
      jobId: uuidv5(`${tenantId.toLowerCase()}/${bucket}`, BACKFILL_NAMESPACE),
    });
    await tx.execute(sql`RELEASE SAVEPOINT avatar_bf_arm`);
  } catch {
    await tx.execute(sql`ROLLBACK TO SAVEPOINT avatar_bf_arm`);
    await tx.execute(sql`RELEASE SAVEPOINT avatar_bf_arm`);
  }
}
