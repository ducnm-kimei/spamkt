// Staff creation SQL (S1-13e; US-TEN-01), inside the caller's transaction after the subscription
// and RBAC revision locks (erd.md "Thứ tự khóa"). Nothing here opens a transaction or locks.
import { sql } from 'drizzle-orm';
import { users } from '../../db/schema/index.js';
import { CURRENT_TENANT } from '../rbac/revision-lock.js';
import type { Tx } from '../../platform/db/index.js';

const IDENTIFIER_INDEXES = new Set(['users_tenant_id_phone_e164_key', 'users_tenant_id_email_key']);

/** True when `error` (or its driver cause) is the unique violation of a login identifier index. */
export function isIdentifierTaken(error: unknown): boolean {
  const e = error as { code?: string; constraint?: string; cause?: unknown } | null | undefined;
  if (e === undefined || e === null) return false;
  if (e.code === '23505' && e.constraint !== undefined && IDENTIFIER_INDEXES.has(e.constraint)) {
    return true;
  }
  return e.cause !== undefined && e.cause !== error && isIdentifierTaken(e.cause);
}

/** Users that count against the plan: active plus invited (owner decision #260), counted live. */
export async function countQuotaUsers(tx: Tx): Promise<number> {
  const r = await tx.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM users WHERE status <> 'disabled'`,
  );
  return r.rows[0]!.n;
}

/** An invited account: no credential, no password. The unique indexes are the caller's 409. */
export async function insertInvitedUser(
  tx: Tx,
  row: { id: string; tenantId: string; fullName: string; phoneE164?: string; email?: string },
): Promise<void> {
  await tx.insert(users).values({ ...row, status: 'invited' });
}

/**
 * Sets subscriptions.used_users to the live count (also repairs a stale counter). Explicit SQL
 * touching only that column: spa_app has no UPDATE on the others. The subscription row is
 * already locked by the quota lock.
 */
export async function syncUsedUsers(tx: Tx): Promise<void> {
  await tx.execute(sql`
    UPDATE subscriptions
       SET used_users = (SELECT count(*)::int FROM users WHERE status <> 'disabled')
     WHERE tenant_id = ${CURRENT_TENANT}`);
}
