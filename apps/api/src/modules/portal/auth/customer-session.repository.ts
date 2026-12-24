// Customer-portal sessions (S11-03a; CLAUDE.md invariants 1, 7, 8; erd.md §18). Raw SQL on purpose:
// spa_app holds column grants on customer_sessions, so a Drizzle insert (which lists every column)
// is refused (42501). Only the SHA-256 of the cookie is stored. Every statement filters on the
// tenant of the transaction as well as RLS, and runs inside the caller's withTenant. A session is
// absolute (90 days from creation, no sliding) and dies with the tenant status/cutoff, a merged
// customer or a revocation.
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import type { AuditActor } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';

const audit = new AuditWriter();
const TENANT = sql`current_setting('app.tenant_id')::uuid`;

/** A live session: aliases `s` customer_sessions, `cu` customers, `t` tenants (S12-03b: shared with the push API). */
export const LIVE_SESSION_SQL = sql`s.revoked_at IS NULL
       AND s.expires_at > now()
       AND t.status = 'active'
       AND (t.session_cutoff_at IS NULL OR s.created_at > t.session_cutoff_at)
       AND cu.merged_into_id IS NULL`;

export type PortalSessionRevokeReason =
  'logout' | 'staff' | 'password_reset' | 'merged' | 'tenant_cutoff';

export interface ResolvedPortalSession {
  readonly sessionId: string;
  readonly accountId: string;
  readonly customerId: string;
}

/** Creates a session valid for 90 days (the table CHECK ties expires_at to created_at); returns its id. */
export async function insertSession(
  tx: Tx,
  input: { accountId: string; tokenDigest: Buffer },
): Promise<string> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    INSERT INTO customer_sessions (id, tenant_id, customer_account_id, token_digest, expires_at)
    VALUES (${uuidv7()}::uuid, ${TENANT}, ${input.accountId}::uuid, ${input.tokenDigest},
            now() + interval '90 days')
    RETURNING id`);
  return rows[0]!.id;
}

/** The live session matching `match`, or undefined: unknown, revoked, expired, the tenant not
 * active or cut off after the session began, or the customer merged into another. */
async function resolveWhere(tx: Tx, match: SQL): Promise<ResolvedPortalSession | undefined> {
  const { rows } = await tx.execute<{
    id: string;
    customer_account_id: string;
    customer_id: string;
  }>(sql`
    SELECT s.id, s.customer_account_id, a.customer_id
      FROM customer_sessions AS s
      JOIN customer_accounts AS a ON (a.tenant_id, a.id) = (s.tenant_id, s.customer_account_id)
      JOIN customers AS cu ON (cu.tenant_id, cu.id) = (a.tenant_id, a.customer_id)
      JOIN tenants AS t ON t.id = s.tenant_id
     WHERE s.tenant_id = ${TENANT}
       AND ${match}
       AND ${LIVE_SESSION_SQL}`);
  const row = rows[0];
  return row === undefined
    ? undefined
    : { sessionId: row.id, accountId: row.customer_account_id, customerId: row.customer_id };
}

/** The live session of a cookie digest, or undefined. */
export const resolveSession = (
  tx: Tx,
  tokenDigest: Buffer,
): Promise<ResolvedPortalSession | undefined> =>
  resolveWhere(tx, sql`s.token_digest = ${tokenDigest}`);

/** The live session with this id (S12-01c: a write re-checks the guard's session inside its own
 * transaction), or undefined under the same conditions as resolveSession. */
export const resolveSessionById = (
  tx: Tx,
  sessionId: string,
): Promise<ResolvedPortalSession | undefined> => resolveWhere(tx, sql`s.id = ${sessionId}::uuid`);

/** Records activity at most every 5 minutes (a read path must not write on every request). */
export async function touchSession(tx: Tx, sessionId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE customer_sessions SET last_seen_at = now(), updated_at = now()
     WHERE tenant_id = ${TENANT} AND id = ${sessionId}::uuid
       AND (last_seen_at IS NULL OR last_seen_at < now() - interval '5 minutes')`);
}

/** Revokes one session; false when it was already revoked or does not exist. No audit row: the
 * caller records the login/logout event of its own flow. */
export async function revokeSession(
  tx: Tx,
  sessionId: string,
  reason: PortalSessionRevokeReason,
): Promise<boolean> {
  const result = await tx.execute(sql`
    UPDATE customer_sessions
       SET revoked_at = now(), revoke_reason = ${reason}, updated_at = now()
     WHERE tenant_id = ${TENANT} AND id = ${sessionId}::uuid AND revoked_at IS NULL`);
  // S12-03b: a push device dies with its session (the revoking flow audits; no row of its own).
  await tx.execute(sql`
    DELETE FROM customer_push_subscriptions
     WHERE tenant_id = ${TENANT} AND customer_session_id = ${sessionId}::uuid`);
  return result.rowCount === 1;
}

export type PortalSessionTarget =
  | { readonly accountId: string; readonly exceptSessionId?: string }
  | { readonly customerId: string }
  | { readonly sessionIds: readonly string[] };

/** Revokes every live session of the target, locking them in id order, and writes one
 * portal.sessions_revoked audit row per customer account in the same transaction. Returns how many
 * sessions THIS call revoked (a rerun returns 0 and audits nothing). */
export async function revokeSessions(
  tx: Tx,
  input: {
    where: PortalSessionTarget;
    reason: Exclude<PortalSessionRevokeReason, 'logout'>;
    /** Who revokes: the customer (password reset), the system or a staff user. */
    actor: Exclude<AuditActor, { kind: 'anonymous' }>;
  },
): Promise<number> {
  const { where } = input;
  let filter: SQL;
  if ('accountId' in where) {
    filter =
      where.exceptSessionId === undefined
        ? sql`s.customer_account_id = ${where.accountId}::uuid`
        : sql`s.customer_account_id = ${where.accountId}::uuid AND s.id <> ${where.exceptSessionId}::uuid`;
  } else if ('customerId' in where) {
    filter = sql`s.customer_account_id IN (
      SELECT a.id FROM customer_accounts AS a
       WHERE a.tenant_id = ${TENANT} AND a.customer_id = ${where.customerId}::uuid)`;
  } else {
    if (where.sessionIds.length === 0) return 0;
    filter = sql`s.id IN (${sql.join(
      where.sessionIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`;
  }
  const locked = await tx.execute<{ id: string }>(sql`
    SELECT s.id FROM customer_sessions AS s
     WHERE s.tenant_id = ${TENANT} AND ${filter}
       AND s.revoked_at IS NULL AND s.expires_at > now()
     ORDER BY s.id FOR NO KEY UPDATE`);
  if (locked.rows.length === 0) return 0;
  const revoked = await tx.execute<{ id: string; customer_account_id: string }>(sql`
    UPDATE customer_sessions
       SET revoked_at = now(), revoke_reason = ${input.reason}, updated_at = now()
     WHERE tenant_id = ${TENANT} AND revoked_at IS NULL
       AND id IN (${sql.join(
         locked.rows.map((r) => sql`${r.id}::uuid`),
         sql`, `,
       )})
     RETURNING id, customer_account_id`);
  if (revoked.rows.length > 0) {
    // S12-03b: the push devices of exactly the sessions this call revoked (portal.sessions_revoked covers them).
    await tx.execute(sql`
      DELETE FROM customer_push_subscriptions
       WHERE tenant_id = ${TENANT}
         AND customer_session_id IN (${sql.join(
           revoked.rows.map((r) => sql`${r.id}::uuid`),
           sql`, `,
         )})`);
  }
  const perAccount = new Map<string, number>();
  for (const row of revoked.rows) {
    perAccount.set(row.customer_account_id, (perAccount.get(row.customer_account_id) ?? 0) + 1);
  }
  for (const accountId of [...perAccount.keys()].sort()) {
    await audit.record(tx, {
      action: 'portal.sessions_revoked',
      actor: input.actor,
      objectId: accountId,
      after: { reason: input.reason, count: perAccount.get(accountId)! },
    });
  }
  return revoked.rows.length;
}
