// Customer-portal credentials (S11-03b; erd.md §18). Raw SQL on purpose (column grants on
// customer_credentials). Every statement filters on the tenant of the caller's withTenant as well as
// RLS. The password hash never leaves the service: never put it in a DTO, a log or an error.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';

const TENANT = sql`current_setting('app.tenant_id')::uuid`;

export interface Lockout {
  readonly failedCount: number;
  readonly lockedUntil: Date | null;
  readonly lockoutLevel: number;
}

export interface LoginState extends Lockout {
  readonly accountId: string;
  readonly customerId: string;
  readonly passwordHash: string;
}

/** The account of a phone blind index with its credential row locked (counters serialise), or
 * undefined (no account, or no credential yet). */
export async function findLoginState(tx: Tx, phoneBidx: Buffer): Promise<LoginState | undefined> {
  const { rows } = await tx.execute<{
    id: string;
    customer_id: string;
    password_hash: string;
    failed_count: number;
    locked_until: Date | null;
    lockout_level: number;
  }>(sql`
    SELECT a.id, a.customer_id, c.password_hash, c.failed_count, c.locked_until, c.lockout_level
      FROM customer_accounts AS a
      JOIN customer_credentials AS c ON (c.tenant_id, c.customer_account_id) = (a.tenant_id, a.id)
     WHERE a.tenant_id = ${TENANT} AND a.phone_bidx = ${phoneBidx}
       FOR NO KEY UPDATE OF c`);
  const row = rows[0];
  return row === undefined
    ? undefined
    : {
        accountId: row.id,
        customerId: row.customer_id,
        passwordHash: row.password_hash,
        failedCount: row.failed_count,
        lockedUntil: row.locked_until,
        lockoutLevel: row.lockout_level,
      };
}

/** Stores the counters after a failed attempt (or a lock-expiry clearing). */
export async function recordLoginFailure(tx: Tx, accountId: string, next: Lockout): Promise<void> {
  await tx.execute(sql`
    UPDATE customer_credentials
       SET failed_count = ${next.failedCount}, locked_until = ${next.lockedUntil},
           lockout_level = ${next.lockoutLevel}, updated_at = now()
     WHERE tenant_id = ${TENANT} AND customer_account_id = ${accountId}::uuid`);
}

/** Clears counters, lock and escalation after a successful login. */
export const recordLoginSuccess = (tx: Tx, accountId: string): Promise<void> =>
  recordLoginFailure(tx, accountId, { failedCount: 0, lockedUntil: null, lockoutLevel: 0 });
