// Login credentials (S1-07c; US-TEN-01, US-TEN-02, issue #194, CLAUDE.md invariants 1 and 7). The
// ONLY module that reads user_credentials (a test fences every other source file off the table), so
// password_hash reaches nothing but PasswordService.verify. Every function runs inside the caller's
// withTenant transaction (spa_app, RLS on) and never opens one; the tenant comes from that
// transaction, never from a request.
//
// Only an `active` user with a credential row can log in: invited (no row yet), disabled and
// unknown identifiers all read as "no credential", and the caller verifies the dummy hash for them.
// Identifiers are unique among non-disabled users (migration 0014), so an active match is unique.
//
// Login flow (S1-07f): (1) findLoginCredential without locks; (2) verify the password OUTSIDE any
// transaction (argon2 takes tens of ms; no row lock is held meanwhile); (3) in the committing
// transaction, lockLoginCredential re-reads the row under lock, in a fixed order (users, then
// user_credentials) shared with every other writer of these rows (S1-09 disable, S1-10 reset), and
// returns undefined if the user is no longer active; the caller then compares the hash it verified
// with the locked one (changed meanwhile: treat as a failure) and writes the counters with
// saveLockoutState. Concurrent attempts on one account serialise on that lock: no lost increment.
// Lockout arithmetic is pure (nextFailureState, clearExpiredLock), on the S1-07a settings, and is
// fed the DATABASE clock: both reads return `now` (the transaction's now()), so every API instance
// judges and sets locks on one clock, whatever its own skew.
import { and, eq, sql } from 'drizzle-orm';
import type { LoginIdentifier } from '@spamkt/shared';
import { userCredentials, users } from '../../db/schema/index.js';
import { type ApiAuthConfig, lockoutSeconds } from '../../platform/config/auth.js';
import type { Tx } from '../../platform/db/index.js';

/** Failed-login state of a credential (user_credentials). */
export interface LockoutState {
  readonly failedCount: number;
  readonly lockedUntil: Date | null;
  readonly lockoutLevel: number;
}

/** What login needs of an active user's credential. Never put it in a DTO, a log or an error. */
export interface LoginCredential extends LockoutState {
  readonly userId: string;
  /** argon2id PHC string: for PasswordService.verify only. */
  readonly passwordHash: string;
  /** The database's now() for this transaction: the only clock for isLocked / nextFailureState. */
  readonly now: Date;
}

const credentialColumns = {
  userId: userCredentials.userId,
  passwordHash: userCredentials.passwordHash,
  failedCount: userCredentials.failedCount,
  lockedUntil: userCredentials.lockedUntil,
  lockoutLevel: userCredentials.lockoutLevel,
  now: sql<Date>`now()`.mapWith(userCredentials.lockedUntil),
};

const identifierMatch = (identifier: LoginIdentifier) =>
  identifier.kind === 'phone'
    ? eq(users.phoneE164, identifier.phoneE164)
    : eq(users.email, identifier.email);

/** The credential of the ACTIVE user with this normalised identifier in the transaction's tenant,
 * or undefined (unknown, invited, disabled, or no credential row). Takes no lock. */
export async function findLoginCredential(
  tx: Tx,
  identifier: LoginIdentifier,
): Promise<LoginCredential | undefined> {
  const rows = await tx
    .select(credentialColumns)
    .from(users)
    .innerJoin(
      userCredentials,
      and(eq(userCredentials.tenantId, users.tenantId), eq(userCredentials.userId, users.id)),
    )
    .where(and(identifierMatch(identifier), eq(users.status, 'active')))
    .limit(2);
  return rows.length === 1 ? rows[0] : undefined; // two would break the unique index: refuse
}

/**
 * Locks the user row, then its credential row (FOR NO KEY UPDATE: foreign keys to users, such as a
 * new session, are not blocked), until the transaction ends, and returns the credential as locked;
 * undefined when the user is not active or has no credential. Always the same two statements, for
 * any id (even one that matches nothing), so every login failure costs the same database work.
 */
export async function lockLoginCredential(
  tx: Tx,
  userId: string,
): Promise<LoginCredential | undefined> {
  const [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.status, 'active')))
    .for('no key update');
  const [row] = await tx
    .select(credentialColumns)
    .from(userCredentials)
    .where(eq(userCredentials.userId, userId))
    .for('no key update');
  return user === undefined ? undefined : row;
}

/**
 * Administrative unlock (S1-09c): locks the user row (any status), then its credential row, in the
 * same order as login, and returns the stored lockout state; undefined when the user has no
 * credential (invited) or does not exist. Never changes the user's status.
 */
export async function lockCredentialForUnlock(
  tx: Tx,
  userId: string,
): Promise<LockoutState | undefined> {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
  const [row] = await tx
    .select({
      failedCount: userCredentials.failedCount,
      lockedUntil: userCredentials.lockedUntil,
      lockoutLevel: userCredentials.lockoutLevel,
    })
    .from(userCredentials)
    .where(eq(userCredentials.userId, userId))
    .for('no key update');
  return row;
}

/** A credential plus the identifiers the password policy compares against. */
export interface PasswordChangeCredential extends LoginCredential {
  readonly phoneE164: string | null;
  readonly email: string | null;
}

/** The credential of an ACTIVE user by id (S1-09d password change), without a lock; undefined when
 * the user is not active or has no credential. */
export async function findPasswordCredential(
  tx: Tx,
  userId: string,
): Promise<PasswordChangeCredential | undefined> {
  const [row] = await tx
    .select({ ...credentialColumns, phoneE164: users.phoneE164, email: users.email })
    .from(users)
    .innerJoin(
      userCredentials,
      and(eq(userCredentials.tenantId, users.tenantId), eq(userCredentials.userId, users.id)),
    )
    .where(and(eq(users.id, userId), eq(users.status, 'active')));
  return row;
}

/** Replaces the hash of a credential locked by lockLoginCredential and clears the failed-login
 * state (the database trigger stamps password_changed_at); false if no row. */
export async function savePasswordHash(
  tx: Tx,
  userId: string,
  passwordHash: string,
): Promise<boolean> {
  const updated = await tx
    .update(userCredentials)
    .set({ passwordHash, ...RESET_LOCKOUT_STATE })
    .where(eq(userCredentials.userId, userId))
    .returning({ userId: userCredentials.userId });
  return updated.length === 1;
}

/** Inserts the first credential of an invited user (activation, S1-10) with clean lockout state
 * and lets the database stamp password_changed_at; false when a credential already exists (nothing
 * written, no error). The caller holds the user lock. A reset of an existing one is
 * lockCredentialForUnlock + savePasswordHash. */
export async function insertCredential(
  tx: Tx,
  tenantId: string,
  userId: string,
  passwordHash: string,
): Promise<boolean> {
  const inserted = await tx
    .insert(userCredentials)
    .values({ tenantId, userId, passwordHash })
    .onConflictDoNothing()
    .returning({ userId: userCredentials.userId });
  return inserted.length === 1;
}

/** Writes the lockout columns of a credential locked by lockLoginCredential; false if no row. */
export async function saveLockoutState(
  tx: Tx,
  userId: string,
  state: LockoutState,
): Promise<boolean> {
  const updated = await tx
    .update(userCredentials)
    .set({
      failedCount: state.failedCount,
      lockedUntil: state.lockedUntil,
      lockoutLevel: state.lockoutLevel,
    })
    .where(eq(userCredentials.userId, userId))
    .returning({ userId: userCredentials.userId });
  return updated.length === 1;
}

/** State after a successful login: counters and lock cleared, escalation reset. */
export const RESET_LOCKOUT_STATE: LockoutState = Object.freeze({
  failedCount: 0,
  lockedUntil: null,
  lockoutLevel: 0,
});

/** Whether the account is locked at `now` (a lock ending exactly now is over). */
export const isLocked = (state: LockoutState, now: Date): boolean =>
  state.lockedUntil !== null && state.lockedUntil.getTime() > now.getTime();

/** An expired lock removed (`cleared` true once, for auth.lockout_cleared); the level is kept so
 * the next lock escalates. A current lock or no lock is returned unchanged. */
export function clearExpiredLock(
  state: LockoutState,
  now: Date,
): { readonly state: LockoutState; readonly cleared: boolean } {
  if (state.lockedUntil === null || isLocked(state, now)) return { state, cleared: false };
  return { state: { ...state, lockedUntil: null }, cleared: true };
}

/**
 * State after a failed attempt on an UNLOCKED account (call clearExpiredLock first; a locked one is
 * refused without counting). The failureThreshold-th consecutive failure locks the account for
 * lockoutSeconds(level), resets the count and raises the level (up to maxLevel), so the next
 * attempt meets the lock and later locks double up to the cap.
 */
export function nextFailureState(
  state: LockoutState,
  now: Date,
  lockout: ApiAuthConfig['lockout'],
): { readonly state: LockoutState; readonly locked: boolean } {
  const failedCount = state.failedCount + 1;
  if (failedCount < lockout.failureThreshold) {
    return { state: { ...state, failedCount }, locked: false };
  }
  const seconds = lockoutSeconds(lockout, state.lockoutLevel);
  return {
    state: {
      failedCount: 0,
      lockedUntil: new Date(now.getTime() + seconds * 1000),
      lockoutLevel: Math.min(state.lockoutLevel + 1, lockout.maxLevel),
    },
    locked: true,
  };
}

/** True when the password changed after the OTP challenge was created (the password step it
 * proves is stale), or when either row is missing. Call under the user/credential locks. */
export async function passwordChangedSinceChallenge(
  tx: Tx,
  userId: string,
  challengeId: string,
): Promise<boolean> {
  const { rows } = await tx.execute<{ stale: boolean }>(sql`
    SELECT c.created_at < k.password_changed_at AS stale
    FROM otp_challenges c, user_credentials k
    WHERE c.id = ${challengeId} AND k.user_id = ${userId}`);
  return rows[0]?.stale !== false;
}
