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
