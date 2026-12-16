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
  /** The database's now() of the reading transaction: the only clock for lock decisions. */
  readonly now: Date;
}

type LoginStateRow = {
  id: string;
  customer_id: string;
  password_hash: string;
  failed_count: number;
  locked_until: Date | string | null;
  lockout_level: number;
  now: Date | string;
};

const toDate = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));

function toLoginState(row: LoginStateRow | undefined): LoginState | undefined {
  return row === undefined
    ? undefined
    : {
        accountId: row.id,
        customerId: row.customer_id,
        passwordHash: row.password_hash,
        failedCount: row.failed_count,
        lockedUntil: row.locked_until === null ? null : toDate(row.locked_until),
        lockoutLevel: row.lockout_level,
        now: toDate(row.now),
      };
}

/** The account of a phone blind index with its credential, WITHOUT any row lock (the password is
 * verified outside the transaction), or undefined (no account, or no credential yet). */
export async function findLoginState(tx: Tx, phoneBidx: Buffer): Promise<LoginState | undefined> {
  const { rows } = await tx.execute<LoginStateRow>(sql`
    SELECT a.id, a.customer_id, c.password_hash, c.failed_count, c.locked_until, c.lockout_level,
           now() AS now
      FROM customer_accounts AS a
      JOIN customer_credentials AS c ON (c.tenant_id, c.customer_account_id) = (a.tenant_id, a.id)
     WHERE a.tenant_id = ${TENANT} AND a.phone_bidx = ${phoneBidx}`);
  return toLoginState(rows[0]);
}

/** The credential row of an account, locked FOR NO KEY UPDATE (failure counters serialise), read
 * after the password check; undefined when it vanished. */
export async function lockLoginState(tx: Tx, accountId: string): Promise<LoginState | undefined> {
  const { rows } = await tx.execute<LoginStateRow>(sql`
    SELECT a.id, a.customer_id, c.password_hash, c.failed_count, c.locked_until, c.lockout_level,
           now() AS now
      FROM customer_accounts AS a
      JOIN customer_credentials AS c ON (c.tenant_id, c.customer_account_id) = (a.tenant_id, a.id)
     WHERE a.tenant_id = ${TENANT} AND a.id = ${accountId}::uuid
       FOR NO KEY UPDATE OF c`);
  return toLoginState(rows[0]);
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

/**
 * Gives the current transaction a Postgres transaction id now (`pg_current_xact_id()` assigns one
 * when the transaction has none yet; PG ≥ 13, EXECUTE granted to PUBLIC, reads no table). A
 * transaction with an xid writes a commit record and waits for the WAL flush on COMMIT, one without
 * is a read-only commit. The login write transaction calls it on every path so a phone with no
 * account (whose lock and UPDATE match no row) commits exactly like a real account's refusal.
 */
export async function assignTransactionId(tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_current_xact_id()`);
}

/** Stores a new password hash and clears the failure counters, lock and escalation (password
 * reset). False when the account has no credential row. */
export async function resetPassword(tx: Tx, accountId: string, hash: string): Promise<boolean> {
  const result = await tx.execute(sql`
    UPDATE customer_credentials
       SET password_hash = ${hash}, failed_count = 0, locked_until = NULL, lockout_level = 0,
           updated_at = now()
     WHERE tenant_id = ${TENANT} AND customer_account_id = ${accountId}::uuid`);
  return result.rowCount === 1;
}

/** True when the phone blind index already has a customer account in this tenant. */
export async function accountExistsForPhone(tx: Tx, phoneBidx: Buffer): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM customer_accounts
     WHERE tenant_id = ${TENANT} AND phone_bidx = ${phoneBidx} LIMIT 1`);
  return rows.length > 0;
}

export interface NewAccount {
  readonly accountId: string;
  readonly customerId: string;
  readonly phoneEnc: Buffer;
  readonly phoneBidx: Buffer;
  readonly termsVersion: string;
  readonly passwordHash: string;
}

/** The account and its credential of a registration, in the caller's transaction (the phone only as
 * an envelope plus its blind index). A unique violation on the phone is the caller's to handle. */
export async function insertAccountWithCredential(tx: Tx, a: NewAccount): Promise<void> {
  await tx.execute(sql`INSERT INTO customer_accounts (id, tenant_id, phone_enc, phone_bidx,
      key_version, phone_verified_at, customer_id, terms_accepted_at, terms_version)
    VALUES (${a.accountId}::uuid, ${TENANT}, ${a.phoneEnc}, ${a.phoneBidx}, 1, now(),
      ${a.customerId}::uuid, now(), ${a.termsVersion})`);
  await tx.execute(sql`INSERT INTO customer_credentials (tenant_id, customer_account_id, password_hash)
    VALUES (${TENANT}, ${a.accountId}::uuid, ${a.passwordHash})`);
}
