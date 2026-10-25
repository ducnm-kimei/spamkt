// Super Admin credentials (S1-15d; US-ADM-01; Q-16 (a); CLAUDE.md invariants 1 (exception 3) and
// 7). The ONLY module that reads platform_admins' password_hash and totp_secret_enc, which reach
// nothing but PasswordService.verify and the TOTP service (S1-15g): never a DTO, a log or an error.
// Every function runs inside the caller's withPlatform transaction (spa_platform) and never opens
// one. Emails arrive already normalised (normalizeEmail of @spamkt/shared: NFKC, trimmed, lower
// case), the form the email CHECK stores.
//
// Login (S1-15j) follows the tenant flow of modules/auth/credentials.repository.ts: (1)
// findLoginAdmin without locks; (2) verify password and TOTP outside any transaction; (3) in the
// committing transaction lockLoginAdmin re-reads the row under lock, the caller compares the hash
// and secret it verified with the locked ones, then consumes the TOTP step (consumeTotpStep) and
// writes the lockout state, which uses the same pure arithmetic (nextFailureState,
// clearExpiredLock, isLocked) fed the DATABASE clock (`now`). Lock order, shared by every writer:
// platform_admins -> platform_sessions -> platform_refresh_tokens. Only `active` admins log in.
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { platformAdmins } from '../../../db/schema/index.js';
import type { Tx } from '../../../platform/db/index.js';
import { type LockoutState, RESET_LOCKOUT_STATE } from '../../auth/credentials.repository.js';

/** What login needs of an active admin. Never put it in a DTO, a log or an error. */
export interface LoginAdmin extends LockoutState {
  readonly adminId: string;
  /** argon2id PHC string: for PasswordService.verify only. */
  readonly passwordHash: string;
  /** Encrypted TOTP secret (platform key, S1-15g): for the TOTP service only. */
  readonly totpSecretEnc: Buffer;
  /** The last consumed RFC 6238 step, or null. */
  readonly lastTotpStep: number | null;
  /** The database's now() for this transaction: the only clock for the lockout arithmetic. */
  readonly now: Date;
}

const loginColumns = {
  adminId: platformAdmins.id,
  passwordHash: platformAdmins.passwordHash,
  totpSecretEnc: platformAdmins.totpSecretEnc,
  lastTotpStep: platformAdmins.lastTotpStep,
  failedCount: platformAdmins.failedCount,
  lockedUntil: platformAdmins.lockedUntil,
  lockoutLevel: platformAdmins.lockoutLevel,
  now: sql<Date>`now()`.mapWith(platformAdmins.lockedUntil),
};

/** The ACTIVE admin with this normalised email, or undefined. Takes no lock. */
export async function findLoginAdmin(tx: Tx, email: string): Promise<LoginAdmin | undefined> {
  const [row] = await tx
    .select(loginColumns)
    .from(platformAdmins)
    .where(and(eq(platformAdmins.email, email), eq(platformAdmins.status, 'active')));
  return row;
}

/** Locks the admin row (FOR NO KEY UPDATE: new sessions referencing it are not blocked) until the
 * transaction ends and returns it as locked; undefined when it is not active. */
export async function lockLoginAdmin(tx: Tx, adminId: string): Promise<LoginAdmin | undefined> {
  const [row] = await tx
    .select(loginColumns)
    .from(platformAdmins)
    .where(and(eq(platformAdmins.id, adminId), eq(platformAdmins.status, 'active')))
    .for('no key update');
  return row;
}

/** 0 <= step < 2^40 (the CHECK of 0020); anything else: RangeError, nothing sent. */
const MAX_TOTP_STEP = 2 ** 40;
function checkStep(step: number): void {
  if (!Number.isSafeInteger(step) || step < 0 || step >= MAX_TOTP_STEP) {
    throw new RangeError('invalid TOTP step');
  }
}

/**
 * Consumes RFC 6238 time step `step` for the admin, atomically: true only for the one call that
 * moved last_totp_step forward to it. A replayed or older step, also from a concurrent login, is
 * false. Only an active admin's step is consumed.
 */
export async function consumeTotpStep(tx: Tx, adminId: string, step: number): Promise<boolean> {
  checkStep(step);
  const { rowCount } = await tx.execute(sql`
    UPDATE platform_admins SET last_totp_step = ${step}, updated_at = now()
     WHERE id = ${adminId}::uuid AND status = 'active'
       AND (last_totp_step IS NULL OR last_totp_step < ${step})
    RETURNING id`);
  return rowCount === 1;
}

/** One admin row updated, updated_at from the database clock; false if no row. */
async function updateAdmin(
  tx: Tx,
  adminId: string,
  values: PgUpdateSetSource<typeof platformAdmins>,
): Promise<boolean> {
  const updated = await tx
    .update(platformAdmins)
    .set({ ...values, updatedAt: sql`now()` })
    .where(eq(platformAdmins.id, adminId))
    .returning({ id: platformAdmins.id });
  return updated.length === 1;
}

/** Writes the lockout columns of an admin locked by lockLoginAdmin; false if no row. */
export const saveAdminLockoutState = (tx: Tx, adminId: string, state: LockoutState) =>
  updateAdmin(tx, adminId, {
    failedCount: state.failedCount,
    lockedUntil: state.lockedUntil,
    lockoutLevel: state.lockoutLevel,
  });

/** After a successful login: counters and lock cleared, last_login_at = the database clock. */
export const markAdminLoggedIn = (tx: Tx, adminId: string) =>
  updateAdmin(tx, adminId, { ...RESET_LOCKOUT_STATE, lastLoginAt: sql`now()` });

/** A Super Admin id: a UUID v7 (CLAUDE.md: v7 primary keys), canonical lower case. Not a tenant
 * id: its own schema, shared with the TOTP envelope binding (totp.service.ts). */
export const platformAdminIdSchema = z.uuid({ version: 'v7' }).transform((id) => id.toLowerCase());

export interface NewAdmin {
  /** From TotpService.sealForNewAdmin, with totpSecretEnc: the envelope is bound to it (S1-15g). */
  readonly id: string;
  /** Normalised (normalizeEmail). */
  readonly email: string;
  readonly fullName: string;
  /** argon2id PHC string (PasswordService.hash). */
  readonly passwordHash: string;
  /** The confirmed TOTP secret, encrypted (S1-15g); its confirmation step is consumed. */
  readonly totpSecretEnc: Buffer;
  readonly confirmedStep: number;
}

/** Enrolment (container CLI, S1-15h): creates an active admin with its confirmed TOTP; undefined
 * when the email is taken (nothing written). */
export async function insertAdmin(tx: Tx, admin: NewAdmin): Promise<string | undefined> {
  checkStep(admin.confirmedStep);
  const id = platformAdminIdSchema.safeParse(admin.id);
  if (!id.success) throw new RangeError('invalid admin id: a UUID v7 is required');
  const [row] = await tx
    .insert(platformAdmins)
    .values({
      id: id.data,
      email: admin.email,
      fullName: admin.fullName,
      passwordHash: admin.passwordHash,
      totpSecretEnc: admin.totpSecretEnc,
      lastTotpStep: admin.confirmedStep,
    })
    .onConflictDoNothing({ target: platformAdmins.email })
    .returning({ id: platformAdmins.id });
  return row?.id;
}

/** The id of the admin with this normalised email under lock, whatever its status (CLI resets);
 * undefined if none. Lock it before revoking its sessions (lock order). */
export async function lockAdminByEmail(tx: Tx, email: string): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: platformAdmins.id })
    .from(platformAdmins)
    .where(eq(platformAdmins.email, email))
    .for('no key update');
  return row?.id;
}

/** CLI password reset: new hash, lockout cleared. The caller revokes the sessions and audits. */
export const replaceAdminPassword = (tx: Tx, adminId: string, passwordHash: string) =>
  updateAdmin(tx, adminId, { passwordHash, ...RESET_LOCKOUT_STATE });

/** CLI TOTP reset: the new confirmed secret and its consumed step in ONE UPDATE (the only write
 * the forward-only trigger lets restart the step), lockout cleared. The caller revokes the
 * sessions and audits. */
export function replaceAdminTotp(
  tx: Tx,
  adminId: string,
  totpSecretEnc: Buffer,
  confirmedStep: number,
): Promise<boolean> {
  checkStep(confirmedStep);
  return updateAdmin(tx, adminId, {
    totpSecretEnc,
    lastTotpStep: confirmedStep,
    ...RESET_LOCKOUT_STATE,
  });
}
