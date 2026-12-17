// S12-03b: a customer's Web Push devices (CLAUDE.md invariants 1, 2, 7; erd.md §18). Raw SQL on
// purpose: spa_app holds column grants on customer_push_subscriptions, so a Drizzle insert (which
// lists every column) is refused (42501). Every statement filters on the tenant of the transaction
// as well as RLS and runs inside the caller's withTenant. Lock order: session -> account -> subscription.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { LIVE_SESSION_SQL } from '../auth/customer-session.repository.js';

const TENANT = sql`current_setting('app.tenant_id')::uuid`;

export interface CustomerSubscriptionRow {
  id: string;
  accountId: string;
  sessionId: string;
  endpointEnc: Buffer;
  p256dhEnc: Buffer;
  authEnc: Buffer;
  keyVersion: number;
  endpointBidx: Buffer;
}

/** Serializes registrations of one account (the staff flow locks the owner row first): eviction
 * deletes rows of the account's other sessions, so two concurrent ones must not interleave. */
export async function lockAccount(tx: Tx, accountId: string): Promise<void> {
  await tx.execute(sql`
    SELECT id FROM customer_accounts
     WHERE tenant_id = ${TENANT} AND id = ${accountId}::uuid FOR NO KEY UPDATE`);
}

/** True when the session is live (same predicate as the guard) and belongs to the account; takes a
 * share lock so a concurrent revocation (which updates the row) waits for this registration. */
export async function lockLiveSession(
  tx: Tx,
  sessionId: string,
  accountId: string,
): Promise<boolean> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT s.id
      FROM customer_sessions AS s
      JOIN customer_accounts AS a ON (a.tenant_id, a.id) = (s.tenant_id, s.customer_account_id)
      JOIN customers AS cu ON (cu.tenant_id, cu.id) = (a.tenant_id, a.customer_id)
      JOIN tenants AS t ON t.id = s.tenant_id
     WHERE s.tenant_id = ${TENANT}
       AND s.id = ${sessionId}::uuid
       AND s.customer_account_id = ${accountId}::uuid
       AND ${LIVE_SESSION_SQL}
       FOR SHARE OF s`);
  return rows.length === 1;
}

/** The row holding this endpoint (any session, any account of the tenant), locked. */
export async function findByBidxForUpdate(
  tx: Tx,
  bidx: Buffer,
): Promise<{ id: string; sessionId: string } | undefined> {
  const { rows } = await tx.execute<{ id: string; customer_session_id: string }>(sql`
    SELECT id, customer_session_id FROM customer_push_subscriptions
     WHERE tenant_id = ${TENANT} AND endpoint_bidx = ${bidx} FOR UPDATE`);
  const row = rows[0];
  return row === undefined ? undefined : { id: row.id, sessionId: row.customer_session_id };
}

export async function deleteById(tx: Tx, id: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM customer_push_subscriptions WHERE tenant_id = ${TENANT} AND id = ${id}::uuid`);
}

export async function insertSubscription(tx: Tx, row: CustomerSubscriptionRow): Promise<boolean> {
  const { rows } = await tx.execute(sql`
    INSERT INTO customer_push_subscriptions
      (id, tenant_id, customer_account_id, customer_session_id,
       endpoint_enc, p256dh_enc, auth_enc, key_version, endpoint_bidx)
    VALUES (${row.id}::uuid, ${TENANT}, ${row.accountId}::uuid, ${row.sessionId}::uuid,
            ${row.endpointEnc}, ${row.p256dhEnc}, ${row.authEnc}, ${row.keyVersion},
            ${row.endpointBidx})
    ON CONFLICT (tenant_id, endpoint_bidx) DO NOTHING
    RETURNING id`);
  return rows.length === 1;
}

/** Same session re-registering: new ciphertext (same AAD row id), the device is seen now. */
export async function updateSubscription(
  tx: Tx,
  id: string,
  row: CustomerSubscriptionRow,
): Promise<void> {
  await tx.execute(sql`
    UPDATE customer_push_subscriptions
       SET endpoint_enc = ${row.endpointEnc}, p256dh_enc = ${row.p256dhEnc},
           auth_enc = ${row.authEnc}, endpoint_bidx = ${row.endpointBidx},
           key_version = ${row.keyVersion}, last_seen_at = now(), updated_at = now()
     WHERE tenant_id = ${TENANT} AND id = ${id}::uuid`);
}

/** Removes the other devices of this session (a new endpoint replaces the old one). */
export async function deleteBySessionExcept(
  tx: Tx,
  sessionId: string,
  keepId: string,
): Promise<void> {
  await tx.execute(sql`
    DELETE FROM customer_push_subscriptions
     WHERE tenant_id = ${TENANT} AND customer_session_id = ${sessionId}::uuid
       AND id <> ${keepId}::uuid`);
}

/** Removes every device of this session; returns the ids removed. */
export async function deleteBySession(tx: Tx, sessionId: string): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    DELETE FROM customer_push_subscriptions
     WHERE tenant_id = ${TENANT} AND customer_session_id = ${sessionId}::uuid
    RETURNING id`);
  return rows.map((row) => row.id);
}

export async function existsForSession(tx: Tx, sessionId: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`
    SELECT 1 FROM customer_push_subscriptions
     WHERE tenant_id = ${TENANT} AND customer_session_id = ${sessionId}::uuid LIMIT 1`);
  return rows.length === 1;
}

/** Keeps the account's `keep` newest devices of live sessions (`protectedId`, the row just written,
 * always first) and drops the rest of that account, dead-session rows included. */
export async function evictBeyond(
  tx: Tx,
  accountId: string,
  keep: number,
  protectedId: string,
): Promise<void> {
  await tx.execute(sql`
    WITH keep AS (
      SELECT sub.id
        FROM customer_push_subscriptions AS sub
        JOIN customer_sessions AS s
          ON (s.tenant_id, s.id, s.customer_account_id)
           = (sub.tenant_id, sub.customer_session_id, sub.customer_account_id)
       WHERE sub.tenant_id = ${TENANT} AND sub.customer_account_id = ${accountId}::uuid
         AND s.revoked_at IS NULL AND s.expires_at > now()
       ORDER BY (sub.id = ${protectedId}::uuid) DESC, sub.updated_at DESC, sub.id DESC
       LIMIT ${keep})
    DELETE FROM customer_push_subscriptions
     WHERE tenant_id = ${TENANT} AND customer_account_id = ${accountId}::uuid
       AND id NOT IN (SELECT id FROM keep)`);
}
