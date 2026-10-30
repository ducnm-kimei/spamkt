// Login OTP challenge persistence (S1-11b; US-TEN-04; CLAUDE.md invariants 1, 7; migration 0018).
// Every function runs inside the caller's withTenant transaction (spa_app, RLS on) and never opens
// one. Only the keyed code digest is stored (otpCodeDigest, S1-11a); a plaintext code never gets
// here. Dormant: nothing routes to it yet.
//
// Lock order shared by every writer: users, then user_credentials, then the challenge row. The
// caller reads the challenge lock-free (readOtpChallenge, lock = false) to learn the user, locks
// the user and credential (lockLoginCredential), and only then takes the challenge row
// (lock = true) and re-reads it. createOtpChallenge locks the user itself. Time is the database
// clock: expiry is judged at clock_timestamp() (a call that waited for a lock is judged when it
// runs), and every expiry is capped at created_at + 15 minutes (CHECK) and never goes down
// (trigger). Counters only move through guarded single statements, so concurrent callers count
// exactly.
import {
  OTP_CHALLENGE_MAX_LIFETIME_SECONDS,
  OTP_CODE_TTL_SECONDS,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_RESENDS,
} from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { otpChallenges, users } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

const LIVE = sql`${otpChallenges.consumedAt} IS NULL AND ${otpChallenges.expiresAt} > clock_timestamp()
  AND ${otpChallenges.attempts} < ${OTP_MAX_ATTEMPTS}`;
const TOUCH = sql`clock_timestamp()`;

export interface OtpChallengeRow {
  readonly id: string;
  readonly userId: string;
  readonly sessionDraftId: string;
  readonly codeHash: Buffer;
  readonly channel: string;
  readonly expiresAt: Date;
  readonly attempts: number;
  readonly resendCount: number;
  readonly consumedAt: Date | null;
  /** True while a code could still be accepted (unconsumed, unexpired, attempts left). */
  readonly live: boolean;
}

/**
 * Inserts a challenge after the password step. The caller picked `id` and `sessionDraftId` (the
 * digest binds both) and computed `digest` for resendCount 0. Locks the user first (undefined when
 * it does not exist in the tenant, nothing written), retires every live challenge of this user
 * (consumed_at = clock_timestamp(): a new password step supersedes the old one) and deletes this
 * user's consumed ones (the preceding UPDATE consumed every live row, so that is all of them; the
 * delete guard allows exactly those). Expiry is the database clock plus the code lifetime. Returns
 * the new expiry.
 *
 * Superseding deletes the earlier challenges together with their attempt history, so this
 * repository cannot throttle a user across challenges: per-user rate limiting of password steps
 * and wrong codes must be enforced by the limiter above it (S1-11d/e).
 */
export async function createOtpChallenge(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly userId: string;
    readonly id: string;
    readonly sessionDraftId: string;
    readonly digest: Buffer;
    readonly channel: string;
  },
): Promise<{ readonly expiresAt: Date } | undefined> {
  const [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.tenantId, input.tenantId), eq(users.id, input.userId)))
    .for('no key update');
  if (user === undefined) return undefined;
  const mine = and(
    eq(otpChallenges.tenantId, input.tenantId),
    eq(otpChallenges.userId, input.userId),
  );
  await tx
    .update(otpChallenges)
    .set({ consumedAt: TOUCH, updatedAt: TOUCH })
    .where(and(mine, sql`${otpChallenges.consumedAt} IS NULL`));
  await tx.delete(otpChallenges).where(and(mine, sql`${otpChallenges.consumedAt} IS NOT NULL`));
  // Explicit column list: INSERT never names consumed_at, created_at or updated_at (grant of 0018).
  const result = await tx.execute<{ expires_at: Date }>(sql`
    INSERT INTO otp_challenges
      (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at)
    VALUES (${input.id}, ${input.tenantId}, ${input.userId}, ${input.sessionDraftId},
      ${input.digest}, ${input.channel}, now() + make_interval(secs => ${OTP_CODE_TTL_SECONDS}))
    RETURNING expires_at`);
  return { expiresAt: new Date(result.rows[0]!.expires_at) };
}

/** The challenge, or undefined for an unknown or other tenant's id. With `lock` the row is taken
 * FOR UPDATE: only after the user and credential locks (module header). */
export async function readOtpChallenge(
  tx: Tx,
  tenantId: string,
  challengeId: string,
  lock: boolean,
): Promise<OtpChallengeRow | undefined> {
  const query = tx
    .select({
      id: otpChallenges.id,
      userId: otpChallenges.userId,
      sessionDraftId: otpChallenges.sessionDraftId,
      codeHash: otpChallenges.codeHash,
      channel: otpChallenges.channel,
      expiresAt: otpChallenges.expiresAt,
      attempts: otpChallenges.attempts,
      resendCount: otpChallenges.resendCount,
      consumedAt: otpChallenges.consumedAt,
      live: sql<boolean>`${LIVE}`,
    })
    .from(otpChallenges)
    .where(and(eq(otpChallenges.tenantId, tenantId), eq(otpChallenges.id, challengeId)));
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

/**
 * Counts one wrong code. Guarded: only a live challenge counts, so the fifth wrong code (and no
 * later one) lands exactly once; that fifth write also cancels the challenge (consumed_at), so a
 * correct code afterwards finds it dead. Undefined when the challenge is not live. The caller must
 * commit this write before answering (do not throw inside the transaction that holds it).
 */
export async function recordWrongOtp(
  tx: Tx,
  tenantId: string,
  challengeId: string,
): Promise<{ readonly attempts: number; readonly cancelled: boolean } | undefined> {
  const [row] = await tx
    .update(otpChallenges)
    .set({
      attempts: sql`${otpChallenges.attempts} + 1`,
      consumedAt: sql`CASE WHEN ${otpChallenges.attempts} + 1 >= ${OTP_MAX_ATTEMPTS} THEN clock_timestamp() END`,
      updatedAt: TOUCH,
    })
    .where(and(eq(otpChallenges.tenantId, tenantId), eq(otpChallenges.id, challengeId), LIVE))
    .returning({ attempts: otpChallenges.attempts });
  return row && { attempts: row.attempts, cancelled: row.attempts >= OTP_MAX_ATTEMPTS };
}

/**
 * Resend: stores the digest of the next code (computed by the caller for resendCount + 1, from
 * the `expectedResendCount` it read under the row lock) on the same row. Guarded on a live
 * challenge, that exact count and the per-challenge cap, so two racing resends cannot both win.
 * Attempts are kept; expiry becomes the later of the current one and min(clock + 5 min,
 * created_at + 15 min), so it never goes down and never passes the lifetime cap. Undefined when
 * not applicable (dead, capped, or the count moved).
 */
export async function rotateOtpChallenge(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly challengeId: string;
    readonly expectedResendCount: number;
    readonly digest: Buffer;
  },
): Promise<{ readonly expiresAt: Date; readonly resendCount: number } | undefined> {
  const [row] = await tx
    .update(otpChallenges)
    .set({
      codeHash: input.digest,
      resendCount: sql`${otpChallenges.resendCount} + 1`,
      expiresAt: sql`GREATEST(${otpChallenges.expiresAt}, LEAST(
        clock_timestamp() + make_interval(secs => ${OTP_CODE_TTL_SECONDS}),
        ${otpChallenges.createdAt} + make_interval(secs => ${OTP_CHALLENGE_MAX_LIFETIME_SECONDS})))`,
      updatedAt: TOUCH,
    })
    .where(
      and(
        eq(otpChallenges.tenantId, input.tenantId),
        eq(otpChallenges.id, input.challengeId),
        eq(otpChallenges.resendCount, input.expectedResendCount),
        sql`${otpChallenges.resendCount} < ${OTP_MAX_RESENDS}`,
        LIVE,
      ),
    )
    .returning({ expiresAt: otpChallenges.expiresAt, resendCount: otpChallenges.resendCount });
  return row;
}

/**
 * The guarded consumption, after the caller verified the code in memory: marks the challenge used
 * only if it is this tenant's and still live. Zero rows (unknown, consumed, expired, exhausted,
 * cross-tenant) is false: the caller treats all alike as invalid and issues nothing.
 */
export async function consumeOtpChallenge(
  tx: Tx,
  tenantId: string,
  challengeId: string,
): Promise<boolean> {
  const rows = await tx
    .update(otpChallenges)
    .set({ consumedAt: TOUCH, updatedAt: TOUCH })
    .where(and(eq(otpChallenges.tenantId, tenantId), eq(otpChallenges.id, challengeId), LIVE))
    .returning({ id: otpChallenges.id });
  return rows.length === 1;
}

/**
 * Retires every live challenge of a user (consumed_at = clock_timestamp()): called by every
 * password writer in the SAME transaction as the write, under the user -> credentials locks, so a
 * password step proved with the old password can neither be resent nor verified afterwards.
 * Returns how many were retired. Consumed rows are left to the next createOtpChallenge.
 */
export async function retireUserOtpChallenges(
  tx: Tx,
  tenantId: string,
  userId: string,
): Promise<number> {
  const rows = await tx
    .update(otpChallenges)
    .set({ consumedAt: TOUCH, updatedAt: TOUCH })
    .where(
      and(
        eq(otpChallenges.tenantId, tenantId),
        eq(otpChallenges.userId, userId),
        sql`${otpChallenges.consumedAt} IS NULL`,
      ),
    )
    .returning({ id: otpChallenges.id });
  return rows.length;
}
