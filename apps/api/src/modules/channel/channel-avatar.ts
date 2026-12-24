import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { normalizeZaloAvatarUrl } from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { armAvatarFetch } from './avatar-arm.js';

/**
 * S26-01c: best-effort save of a user's Zalo avatar source URL from a profile lookup.
 * Only fills an empty `source_url` (contact sync is the source of truth); never clears or
 * overwrites. Any failure is rolled back to its own savepoint and swallowed, so it can never
 * affect the message, customer or lookup state. Nothing about the URL or uid is logged.
 */
export async function saveProfileAvatarSource(
  tx: Tx,
  input: { accountId: string; uid: string; avatarUrl: string | null },
): Promise<void> {
  const url = normalizeZaloAvatarUrl(input.avatarUrl);
  if (url === null) return;
  await tx.execute(sql`SAVEPOINT profile_avatar`);
  let tenantId: string | undefined;
  try {
    // The tenant comes from the account row under RLS; a plain read, no lock on channel_accounts.
    const written = await tx.execute<{ tenant_id: string }>(sql`INSERT INTO channel_avatars
      (tenant_id, id, channel_account_id, kind, external_id, source_url)
      SELECT a.tenant_id, ${uuidv7()}, a.id, 'user', ${input.uid}, ${url}
      FROM channel_accounts a WHERE a.id = ${input.accountId}
      ON CONFLICT (tenant_id, channel_account_id, kind, external_id)
      DO UPDATE SET source_url = EXCLUDED.source_url, updated_at = now()
      WHERE channel_avatars.source_url IS NULL
      RETURNING tenant_id`);
    await tx.execute(sql`RELEASE SAVEPOINT profile_avatar`);
    tenantId = written.rows[0]?.tenant_id;
  } catch {
    await tx.execute(sql`ROLLBACK TO SAVEPOINT profile_avatar`);
    await tx.execute(sql`RELEASE SAVEPOINT profile_avatar`);
    return;
  }
  // S26-02b: arm only after the save is released (own savepoint, never throws).
  if (tenantId) await armAvatarFetch(tx, tenantId, input.accountId);
}

/**
 * S26-02d: best-effort save of an avatar source found by the quota-bounded backfill. Unlike
 * `saveProfileAvatarSource` it may replace a stored URL (refresh): a changed URL goes back to
 * pending through the `channel_avatars_source_change` trigger; an unchanged URL of a stale
 * stored/failed copy is requeued explicitly. A URL that is not a Zalo CDN URL only touches the
 * "checked, no avatar" marker. Any failure is rolled back to its own savepoint and swallowed;
 * nothing about the URL or uid is logged.
 */
export async function saveBackfillAvatar(
  tx: Tx,
  input: { accountId: string; uid: string; avatarUrl: string | null },
): Promise<void> {
  const url = normalizeZaloAvatarUrl(input.avatarUrl);
  if (url === null) {
    await touchAvatarMarker(tx, { accountId: input.accountId, uid: input.uid });
    return;
  }
  await tx.execute(sql`SAVEPOINT backfill_avatar`);
  let tenantId: string | undefined;
  try {
    const written = await tx.execute<{ tenant_id: string }>(sql`INSERT INTO channel_avatars
      (tenant_id, id, channel_account_id, kind, external_id, source_url)
      SELECT a.tenant_id, ${uuidv7()}, a.id, 'user', ${input.uid}, ${url}
      FROM channel_accounts a WHERE a.id = ${input.accountId} AND a.lifecycle = 'active'
      ON CONFLICT (tenant_id, channel_account_id, kind, external_id)
      DO UPDATE SET source_url = EXCLUDED.source_url, updated_at = now()
      WHERE channel_avatars.source_url IS DISTINCT FROM EXCLUDED.source_url
      RETURNING tenant_id`);
    tenantId = written.rows[0]?.tenant_id;
    if (!tenantId) {
      // Same URL: requeue only a stale stored copy (> 30 days) or a failed one; a fresh stored
      // copy can be due solely to a missing Zalo name and must stay stored.
      const requeued = await tx.execute<{ tenant_id: string }>(sql`UPDATE channel_avatars
        SET status = 'pending', attempts = 0, last_error = NULL, next_attempt_at = NULL,
          updated_at = now()
        WHERE channel_account_id = ${input.accountId} AND kind = 'user'
          AND external_id = ${input.uid} AND source_url = ${url} AND status <> 'pending'
          AND (status = 'failed'
            OR (status = 'stored' AND (fetched_at IS NULL OR fetched_at < now() - interval '30 days')))
        RETURNING tenant_id`);
      tenantId = requeued.rows[0]?.tenant_id;
    }
    await tx.execute(sql`RELEASE SAVEPOINT backfill_avatar`);
  } catch {
    await tx.execute(sql`ROLLBACK TO SAVEPOINT backfill_avatar`);
    await tx.execute(sql`RELEASE SAVEPOINT backfill_avatar`);
    return;
  }
  if (tenantId) await armAvatarFetch(tx, tenantId, input.accountId);
}

/**
 * S26-02d: records that a uid was checked (a new row is the "checked, no avatar" marker: no
 * source URL, pending, attempts 0) or bumps `updated_at` of an existing row, which restarts its
 * 7-day wait. Never changes `source_url` or `status`. Best effort, own savepoint, swallowed.
 */
export async function touchAvatarMarker(
  tx: Tx,
  input: { accountId: string; uid: string },
): Promise<void> {
  await tx.execute(sql`SAVEPOINT backfill_marker`);
  try {
    await tx.execute(sql`INSERT INTO channel_avatars
      (tenant_id, id, channel_account_id, kind, external_id)
      SELECT a.tenant_id, ${uuidv7()}, a.id, 'user', ${input.uid}
      FROM channel_accounts a WHERE a.id = ${input.accountId} AND a.lifecycle = 'active'
      ON CONFLICT (tenant_id, channel_account_id, kind, external_id)
      DO UPDATE SET updated_at = now()`);
    await tx.execute(sql`RELEASE SAVEPOINT backfill_marker`);
  } catch {
    await tx.execute(sql`ROLLBACK TO SAVEPOINT backfill_marker`);
    await tx.execute(sql`RELEASE SAVEPOINT backfill_marker`);
  }
}
