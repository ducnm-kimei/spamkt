// Login sessions and refresh-token rotation (S1-07d; US-TEN-03, 06, 07; erd.md §4; CLAUDE.md
// invariants 1, 7 and 8). Builds on user_sessions / refresh_tokens (S1-06a, migration 0017). Every
// function runs inside the caller's withTenant transaction (spa_app, RLS on), never opens one, and
// takes the tenant from it (current_setting('app.tenant_id')), never from a request. The caller
// writes the audit event (auth.login_succeeded, auth.session_revoked, ...) in that same transaction,
// so a session change and its audit row commit or roll back together.
//
// Times come from the database clock (now(), one value per transaction): every API instance sets
// and judges expiry on the same clock. A session's idle expiry slides by `idleSeconds` from now but
// never past its absolute expiry (CHECK idle_expires_at <= expires_at): LEAST(now() + idle,
// expires_at). A refresh token expires with the idle expiry it was issued under.
//
// Lock order, shared by rotation, logout and every revocation: the user_sessions row first (FOR NO
// KEY UPDATE), then its refresh_tokens rows. Two refreshes with one token therefore serialise on
// the session row: the first rotates, the second finds the token used (reuse) and revokes the
// session, deliberately (no grace period). Rotation marks the old token used and never deletes it
// (`UPDATE ... SET used_at = now() WHERE used_at IS NULL RETURNING`: no row = reuse), so replay
// stays detectable until the cleanup job (S1-06) removes expired rows. Revocation is final (trigger
// keep_once_set keeps the first revoked_at / reason): a revoke function reports whether THIS call
// revoked the session, so exactly one state-transition audit is written.
// Only digests (SHA-256, token.service.ts) reach these functions: never a raw token.
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { refreshTokens, SESSION_REVOKE_REASONS, userSessions } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

export type SessionRevokeReason = (typeof SESSION_REVOKE_REASONS)[number];

const TENANT = sql`current_setting('app.tenant_id')::uuid`;
const NOW = sql`now()`;
const after = (seconds: number) => sql`now() + make_interval(secs => ${seconds})`;
const slid = (idleSeconds: number) => sql`LEAST(${after(idleSeconds)}, ${userSessions.expiresAt})`;

export interface SessionLifetimes {
  /** Sliding idle lifetime (30 days, ApiAuthConfig.refreshIdleTtlSeconds). */
  readonly idleSeconds: number;
  /** Absolute lifetime from login (90 days, refreshAbsoluteTtlSeconds). */
  readonly absoluteSeconds: number;
}

export interface NewSession {
  readonly userId: string;
  /** SHA-256 digest of the first refresh token (generateRefreshToken). */
  readonly refreshTokenDigest: Buffer;
  /** Derived from the User-Agent ("iPhone · Safari", 1..80 characters), never the raw header. */
  readonly deviceLabel?: string;
  /** Trusted client IP (S1-02). */
  readonly ip?: string;
}

export interface SessionTimes {
  readonly sessionId: string;
  readonly userId: string;
  readonly idleExpiresAt: Date;
  readonly expiresAt: Date;
}

/** Creates a session and its first refresh token (both or neither: the caller's transaction). */
export async function createSession(
  tx: Tx,
  session: NewSession,
  lifetimes: SessionLifetimes,
): Promise<SessionTimes> {
  const sessionId = uuidv7();
  const [created] = await tx
    .insert(userSessions)
    .values({
      id: sessionId,
      tenantId: TENANT,
      userId: session.userId,
      lastSeenAt: NOW,
      expiresAt: after(lifetimes.absoluteSeconds),
      idleExpiresAt: sql`LEAST(${after(lifetimes.idleSeconds)}, ${after(lifetimes.absoluteSeconds)})`,
      deviceLabel: session.deviceLabel ?? null,
      lastIp: session.ip ?? null,
    })
    .returning({ idleExpiresAt: userSessions.idleExpiresAt, expiresAt: userSessions.expiresAt });
  await insertRefreshToken(tx, sessionId, session.refreshTokenDigest, created!.idleExpiresAt);
  return { sessionId, userId: session.userId, ...created! };
}

async function insertRefreshToken(tx: Tx, sessionId: string, digest: Buffer, expiresAt: Date) {
  await tx.insert(refreshTokens).values({
    id: uuidv7(),
    tenantId: TENANT,
    sessionId,
    tokenHash: digest,
    issuedAt: NOW,
    expiresAt,
  });
}

/** The session row under lock (session-first order), with the database clock; undefined if none. */
export async function lockSession(tx: Tx, sessionId: string) {
  const [row] = await tx
    .select({
      sessionId: userSessions.id,
      userId: userSessions.userId,
      revokedAt: userSessions.revokedAt,
      idleExpiresAt: userSessions.idleExpiresAt,
      expiresAt: userSessions.expiresAt,
      now: sql<Date>`now()`.mapWith(userSessions.expiresAt),
    })
    .from(userSessions)
    .where(eq(userSessions.id, sessionId))
    .for('no key update');
  return row;
}

/** Whether a locked session can still be used at the database time it was read. */
export const isSessionLive = (s: NonNullable<Awaited<ReturnType<typeof lockSession>>>) =>
  s.revokedAt === null && s.idleExpiresAt > s.now && s.expiresAt > s.now;

export type RotationOutcome =
  /** No token with this digest in the tenant (never issued, cleaned up, or another tenant's). */
  | { readonly kind: 'unknown' }
  /** The session was already revoked, or the session or token has expired: log in again. */
  | { readonly kind: 'revoked' | 'expired'; readonly sessionId: string; readonly userId: string }
  /** The token had already been used: THIS call revoked the session (reason refresh_reuse);
   * `revoked` false if a concurrent call did it first (then write no second audit). */
  | {
      readonly kind: 'reused';
      readonly sessionId: string;
      readonly userId: string;
      readonly revoked: boolean;
    }
  | ({ readonly kind: 'rotated' } & SessionTimes);

/**
 * Rotates the refresh token with digest `presented` into `next`: marks it used, slides the idle
 * expiry (clamped to the absolute one) and issues `next` with that expiry. A used token is reuse:
 * the session is revoked (refresh_reuse) and the caller audits it and commits BEFORE answering
 * with an error, so the revocation survives.
 */
export async function rotateRefreshToken(
  tx: Tx,
  presented: Buffer,
  next: Buffer,
  idleSeconds: number,
): Promise<RotationOutcome> {
  const [token] = await tx
    .select({
      id: refreshTokens.id,
      sessionId: refreshTokens.sessionId,
      expiresAt: refreshTokens.expiresAt,
    })
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, presented));
  if (token === undefined) return { kind: 'unknown' };
  const session = await lockSession(tx, token.sessionId);
  if (session === undefined) return { kind: 'unknown' }; // deleted meanwhile (cascade)
  const ids = { sessionId: session.sessionId, userId: session.userId };
  if (session.revokedAt !== null) return { kind: 'revoked', ...ids };
  if (!isSessionLive(session) || token.expiresAt <= session.now) return { kind: 'expired', ...ids };
  // The authoritative reuse check, under the session lock: only an unused token is marked.
  const marked = await tx
    .update(refreshTokens)
    .set({ usedAt: NOW, updatedAt: NOW })
    .where(and(eq(refreshTokens.id, token.id), isNull(refreshTokens.usedAt)))
    .returning({ id: refreshTokens.id });
  if (marked.length === 0) {
    const revoked = await revokeSession(tx, session.sessionId, 'refresh_reuse');
    return { kind: 'reused', ...ids, revoked };
  }
  const [slidTimes] = await tx
    .update(userSessions)
    .set({ idleExpiresAt: slid(idleSeconds), lastSeenAt: NOW, updatedAt: NOW })
    .where(eq(userSessions.id, session.sessionId))
    .returning({ idleExpiresAt: userSessions.idleExpiresAt, expiresAt: userSessions.expiresAt });
  await insertRefreshToken(tx, session.sessionId, next, slidTimes!.idleExpiresAt);
  return { kind: 'rotated', ...ids, ...slidTimes! };
}

/** Revokes one session (its row lock is the session-first lock); true only if THIS call revoked
 * it, so the caller writes exactly one auth.session_revoked. */
export async function revokeSession(
  tx: Tx,
  sessionId: string,
  reason: SessionRevokeReason,
): Promise<boolean> {
  const revoked = await tx
    .update(userSessions)
    .set({ revokedAt: NOW, revokeReason: reason, updatedAt: NOW })
    .where(and(eq(userSessions.id, sessionId), isNull(userSessions.revokedAt)))
    .returning({ id: userSessions.id });
  return revoked.length === 1;
}

/** Revokes every unrevoked session of a user (disable, password change: S1-09, S1-10); returns
 * the ids THIS call revoked, for one audit each. */
export async function revokeUserSessions(
  tx: Tx,
  userId: string,
  reason: SessionRevokeReason,
): Promise<string[]> {
  // Lock in id order first, so two bulk revocations of one user cannot deadlock.
  const locked = await tx
    .select({ id: userSessions.id })
    .from(userSessions)
    .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)))
    .orderBy(userSessions.id)
    .for('no key update');
  if (locked.length === 0) return [];
  const revoked = await tx
    .update(userSessions)
    .set({ revokedAt: NOW, revokeReason: reason, updatedAt: NOW })
    .where(
      and(
        inArray(
          userSessions.id,
          locked.map((row) => row.id),
        ),
        isNull(userSessions.revokedAt),
      ),
    )
    .returning({ id: userSessions.id });
  return revoked.map((row) => row.id).sort();
}
