// S3-14a/b: caller supplies the tenant transaction; locks: users -> sessions -> subscriptions.
import { sql } from 'drizzle-orm';
import type { PushDevice } from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';

// Same predicate as SESSION_LIVE in auth/sessions.repository.ts; no reverse dependency.
export const LIVE = sql`(user_sessions.revoked_at IS NULL AND user_sessions.idle_expires_at > now()
  AND user_sessions.expires_at > now())`;
export interface SubscriptionRow {
  id: string;
  userId: string;
  sessionId: string;
  platform: PushDevice['platform'];
  deviceLabel: string | null;
  endpointEnc: Buffer;
  p256dhEnc: Buffer;
  authEnc: Buffer;
  keyVersion: number;
  endpointBidx: Buffer;
}
export async function lockUser(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`);
}
export async function lockLiveSession(tx: Tx, userId: string, sessionId: string): Promise<boolean> {
  const r = await tx.execute(sql`SELECT 1 FROM user_sessions
    WHERE id = ${sessionId} AND user_id = ${userId} AND ${LIVE} FOR SHARE`);
  return r.rows.length === 1;
}
// Registration alone may transfer a known endpoint within this tenant (brainstorm §3.3).
export async function findByBidxForUpdate(tx: Tx, bidx: Buffer): Promise<string | undefined> {
  const r = await tx.execute(sql`SELECT id FROM push_subscriptions
    WHERE endpoint_bidx = ${bidx} FOR UPDATE`);
  return (r.rows[0] as { id: string } | undefined)?.id;
}
export async function insertSubscription(tx: Tx, row: SubscriptionRow): Promise<boolean> {
  const r = await tx.execute(sql`INSERT INTO push_subscriptions
    (id, tenant_id, user_id, session_id, platform, device_label,
     endpoint_enc, p256dh_enc, auth_enc, key_version, endpoint_bidx)
    VALUES (${row.id}, current_setting('app.tenant_id')::uuid, ${row.userId}, ${row.sessionId},
      ${row.platform}, ${row.deviceLabel}, ${row.endpointEnc}, ${row.p256dhEnc}, ${row.authEnc},
      ${row.keyVersion}, ${row.endpointBidx})
    ON CONFLICT (tenant_id, endpoint_bidx) DO NOTHING RETURNING id`);
  return r.rows.length === 1;
}
export async function updateSubscription(tx: Tx, id: string, row: SubscriptionRow): Promise<void> {
  await tx.execute(sql`UPDATE push_subscriptions SET user_id = ${row.userId},
    session_id = ${row.sessionId}, platform = ${row.platform}, device_label = ${row.deviceLabel},
    endpoint_enc = ${row.endpointEnc}, p256dh_enc = ${row.p256dhEnc}, auth_enc = ${row.authEnc},
    key_version = ${row.keyVersion}, failure_count = 0, last_failure_at = NULL, updated_at = now()
    WHERE id = ${id}`);
}
/** Keeps the caller's `keep` newest live devices (the cap listLive shows) and drops everything
 * else of that user, dead-session rows included. `protectedId` (the row just written) is always
 * kept: updated_at = now() is the transaction start, so a concurrent registration can look
 * newer. */
export async function evictBeyond(
  tx: Tx,
  userId: string,
  keep: number,
  protectedId: string,
): Promise<string[]> {
  const r = await tx.execute(sql`DELETE FROM push_subscriptions WHERE user_id = ${userId}
    AND id NOT IN (SELECT p.id FROM push_subscriptions p JOIN user_sessions
        ON user_sessions.id = p.session_id AND user_sessions.tenant_id = p.tenant_id
      WHERE p.user_id = ${userId} AND user_sessions.user_id = ${userId}
        AND (${LIVE} OR p.id = ${protectedId})
      ORDER BY (p.id = ${protectedId}) DESC, p.updated_at DESC, p.id DESC LIMIT ${keep})
    RETURNING id`);
  return (r.rows as { id: string }[]).map((row) => row.id);
}
export async function listLive(tx: Tx, userId: string, sessionId: string): Promise<PushDevice[]> {
  const r = await tx.execute(sql`SELECT p.id, p.platform, p.device_label AS "deviceLabel",
    to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
    to_char(p.last_success_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastSuccessAt",
    p.session_id = ${sessionId} AS current
    FROM push_subscriptions p JOIN user_sessions
      ON user_sessions.id = p.session_id AND user_sessions.tenant_id = p.tenant_id
    WHERE p.user_id = ${userId} AND user_sessions.user_id = ${userId} AND ${LIVE}
    ORDER BY p.updated_at DESC, p.id DESC LIMIT 10`);
  return r.rows as PushDevice[];
}
export async function deleteOwn(tx: Tx, userId: string, id: string): Promise<boolean> {
  const r = await tx.execute(sql`DELETE FROM push_subscriptions
    WHERE id = ${id} AND user_id = ${userId} RETURNING id`);
  return r.rows.length === 1;
}
/** Called right AFTER the UPDATE that revoked these sessions, in the same transaction; only the
 * ids that call revoked (tenant-data: cut exactly the revoked sessionIds). RLS bounds the tenant. */
export async function deleteSessionPushSubscriptions(
  tx: Tx,
  sessionIds: readonly string[],
): Promise<number> {
  if (sessionIds.length === 0) return 0;
  const r = await tx.execute(sql`DELETE FROM push_subscriptions
    WHERE session_id = ANY(ARRAY[${sql.join(
      sessionIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]) RETURNING id`);
  return r.rows.length;
}
/** Rows of the user whose session is no longer live (expired, or revoked before S3-14b). */
export async function purgeDeadSessions(tx: Tx, userId: string): Promise<string[]> {
  const r = await tx.execute(sql`DELETE FROM push_subscriptions p USING user_sessions
    WHERE user_sessions.id = p.session_id AND user_sessions.tenant_id = p.tenant_id
      AND p.user_id = ${userId} AND NOT ${LIVE} RETURNING p.id`);
  return (r.rows as { id: string }[]).map((row) => row.id);
}
export interface CurrentDevice {
  id: string;
  endpointEnc: Buffer;
  p256dhEnc: Buffer;
  authEnc: Buffer;
}
/** The caller's own device of the calling, live session (the test push target only). */
export async function findOwnCurrent(
  tx: Tx,
  userId: string,
  sessionId: string,
  id: string,
): Promise<CurrentDevice | undefined> {
  const r = await tx.execute(sql`SELECT p.id, p.endpoint_enc AS "endpointEnc",
    p.p256dh_enc AS "p256dhEnc", p.auth_enc AS "authEnc"
    FROM push_subscriptions p JOIN user_sessions
      ON user_sessions.id = p.session_id AND user_sessions.tenant_id = p.tenant_id
    WHERE p.id = ${id} AND p.user_id = ${userId} AND p.session_id = ${sessionId}
      AND user_sessions.user_id = ${userId} AND ${LIVE}`);
  return r.rows[0] as CurrentDevice | undefined;
}
/** Delivery bookkeeping of a test push; updated_at is the registration time and stays. */
export async function recordTestResult(
  tx: Tx,
  id: string,
  outcome: 'success' | 'failure',
): Promise<void> {
  await tx.execute(
    outcome === 'success'
      ? sql`UPDATE push_subscriptions SET last_success_at = now(), failure_count = 0
          WHERE id = ${id}`
      : sql`UPDATE push_subscriptions SET last_failure_at = now(),
          failure_count = failure_count + 1 WHERE id = ${id}`,
  );
}
