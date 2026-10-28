// Super Admin sessions and refresh-token rotation (S1-15e; US-ADM-01; erd.md §5; CLAUDE.md
// invariants 1 (exception 3) and 7): the rules of the tenant modules/auth/sessions.repository.ts
// minus the tenant, in the caller's withPlatform transaction (the caller audits in it). Database
// clock; the idle expiry slides, clamped to the absolute one; a token expires with the idle expiry
// it was issued under. Lock order: platform_admins -> platform_sessions -> platform_refresh_tokens;
// creation and revokeAdminSessions take the admin row lock, so no session is added to an admin
// being disabled or reset. Reuse detection is strict (no grace window): concurrent refreshes with
// one token serialise on the session row; the first rotates (`UPDATE ... WHERE used_at IS NULL
// RETURNING`), the second revokes the session (refresh_reuse), which the caller audits and COMMITS
// before answering. Used tokens are kept; revocation is final; revoke functions report what THIS
// call revoked. Only SHA-256 digests reach these functions, never a raw token.
import { and, eq, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import {
  platformAdmins,
  platformRefreshTokens as tokens,
  PLATFORM_SESSION_REVOKE_REASONS,
  platformSessions as sessions,
} from '../../../db/schema/index.js';
import type { Tx } from '../../../platform/db/index.js';
import type { SessionLifetimes } from '../../auth/sessions.repository.js';

export type PlatformSessionRevokeReason = (typeof PLATFORM_SESSION_REVOKE_REASONS)[number];

const NOW = sql`now()`;
const after = (seconds: number) => sql`now() + make_interval(secs => ${seconds})`;

export interface NewPlatformSession {
  readonly adminId: string;
  /** SHA-256 digest of the first refresh token. */
  readonly refreshTokenDigest: Buffer;
  /** Derived from the User-Agent (1..80 characters), never the raw header. */
  readonly deviceLabel?: string;
  /** Trusted client IP (S1-02). */
  readonly ip?: string;
}

export interface PlatformSessionTimes {
  readonly sessionId: string;
  readonly adminId: string;
  readonly idleExpiresAt: Date;
  readonly expiresAt: Date;
}

/** Locks the admin row (first in the lock order; cheap when already held) and returns its status,
 * or undefined when there is no such admin. */
async function lockAdmin(tx: Tx, adminId: string): Promise<string | undefined> {
  const [row] = await tx
    .select({ status: platformAdmins.status })
    .from(platformAdmins)
    .where(eq(platformAdmins.id, adminId))
    .for('no key update');
  return row?.status;
}

/** Creates a session and its first refresh token (both or neither: the caller's transaction),
 * under the admin row lock; undefined (nothing written) unless the admin is active, so a
 * concurrent disable either sees this session or this call sees the disable. */
export async function createPlatformSession(
  tx: Tx,
  session: NewPlatformSession,
  lifetimes: SessionLifetimes,
): Promise<PlatformSessionTimes | undefined> {
  if ((await lockAdmin(tx, session.adminId)) !== 'active') return undefined;
  const sessionId = uuidv7();
  const [created] = await tx
    .insert(sessions)
    .values({
      id: sessionId,
      adminId: session.adminId,
      lastSeenAt: NOW,
      expiresAt: after(lifetimes.absoluteSeconds),
      idleExpiresAt: sql`LEAST(${after(lifetimes.idleSeconds)}, ${after(lifetimes.absoluteSeconds)})`,
      deviceLabel: session.deviceLabel ?? null,
      lastIp: session.ip ?? null,
    })
    .returning({ idleExpiresAt: sessions.idleExpiresAt, expiresAt: sessions.expiresAt });
  await insertRefreshToken(tx, sessionId, session.refreshTokenDigest);
  return { sessionId, adminId: session.adminId, ...created! };
}

/** A token expiring exactly with the session's current idle expiry, copied in SQL. */
async function insertRefreshToken(tx: Tx, sessionId: string, digest: Buffer): Promise<void> {
  const { rowCount } = await tx.execute(sql`
    INSERT INTO platform_refresh_tokens (id, session_id, token_hash, issued_at, expires_at)
    SELECT ${uuidv7()}::uuid, s.id, ${digest}::bytea, now(), s.idle_expires_at
      FROM platform_sessions s
     WHERE s.id = ${sessionId}::uuid`);
  if (rowCount !== 1) throw new Error('refresh token not issued: session missing');
}

/** THE liveness rule of a platform session, on the database clock. */
const SESSION_LIVE = sql<boolean>`(${sessions.revokedAt} IS NULL
  AND ${sessions.idleExpiresAt} > now() AND ${sessions.expiresAt} > now())`;

/**
 * Whether the session behind a verified platform access token may serve this request (every
 * request, S1-15l): the session exists for this admin and is live, and the admin is `active`.
 * The database is the only source; errors propagate (the guard answers 503, fail closed).
 */
export async function isPlatformSessionActive(
  tx: Tx,
  principal: { readonly sub: string; readonly sid: string },
): Promise<boolean> {
  const rows = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .innerJoin(platformAdmins, eq(platformAdmins.id, sessions.adminId))
    .where(
      and(
        eq(sessions.id, principal.sid),
        eq(sessions.adminId, principal.sub),
        SESSION_LIVE,
        eq(platformAdmins.status, 'active'),
      ),
    );
  return rows.length === 1;
}

export type PlatformRotationOutcome =
  | { readonly kind: 'unknown' }
  /** `admin_inactive`: the admin is disabled; nothing rotated or issued (as isPlatformSessionActive). */
  | {
      readonly kind: 'revoked' | 'expired' | 'admin_inactive';
      readonly sessionId: string;
      readonly adminId: string;
    }
  /** THIS call revoked the session (refresh_reuse): audit and commit before answering. */
  | { readonly kind: 'reused'; readonly sessionId: string; readonly adminId: string }
  | ({ readonly kind: 'rotated' } & PlatformSessionTimes);

/**
 * Rotates the token with digest `presented` into `next`: marks it used, slides the idle expiry
 * (clamped) and issues `next`. A used token of a live session is reuse: the session is revoked.
 */
export async function rotatePlatformRefreshToken(
  tx: Tx,
  presented: Buffer,
  next: Buffer,
  options: { readonly idleSeconds: number; readonly ip?: string },
): Promise<PlatformRotationOutcome> {
  const [token] = await tx
    .select({ id: tokens.id, sessionId: tokens.sessionId })
    .from(tokens)
    .where(eq(tokens.tokenHash, presented));
  if (token === undefined) return { kind: 'unknown' };
  const [session] = await tx
    .select({
      adminId: sessions.adminId,
      revokedAt: sessions.revokedAt,
      live: SESSION_LIVE,
      adminStatus: platformAdmins.status,
    })
    .from(sessions)
    .innerJoin(platformAdmins, eq(platformAdmins.id, sessions.adminId))
    .where(eq(sessions.id, token.sessionId))
    .for('no key update', { of: sessions });
  if (session === undefined) return { kind: 'unknown' }; // deleted meanwhile (cascade)
  const ids = { sessionId: token.sessionId, adminId: session.adminId };
  if (session.revokedAt !== null) return { kind: 'revoked', ...ids };
  if (!session.live) return { kind: 'expired', ...ids };
  if (session.adminStatus !== 'active') return { kind: 'admin_inactive', ...ids };
  const marked = await tx
    .update(tokens)
    .set({ usedAt: NOW, updatedAt: NOW })
    .where(and(eq(tokens.id, token.id), isNull(tokens.usedAt), sql`${tokens.expiresAt} > now()`))
    .returning({ id: tokens.id });
  if (marked.length === 0) {
    // Read under the session lock: a used token is reuse even if it has expired since.
    const [state] = await tx
      .select({ usedAt: tokens.usedAt })
      .from(tokens)
      .where(eq(tokens.id, token.id));
    if (state === undefined || state.usedAt === null) return { kind: 'expired', ...ids };
    await revokePlatformSession(tx, token.sessionId, 'refresh_reuse');
    return { kind: 'reused', ...ids };
  }
  const [times] = await tx
    .update(sessions)
    .set({
      idleExpiresAt: sql`LEAST(${after(options.idleSeconds)}, ${sessions.expiresAt})`,
      lastSeenAt: NOW,
      ...(options.ip === undefined ? {} : { lastIp: options.ip }),
      updatedAt: NOW,
    })
    .where(eq(sessions.id, token.sessionId))
    .returning({ idleExpiresAt: sessions.idleExpiresAt, expiresAt: sessions.expiresAt });
  await insertRefreshToken(tx, token.sessionId, next);
  return { kind: 'rotated', ...ids, ...times! };
}

/** Locks one session row (logout, S1-15k) and returns its admin, or undefined when there is none.
 * Takes no admin lock: holding only this row cannot invert the lock order. */
export async function lockPlatformSession(
  tx: Tx,
  sessionId: string,
): Promise<{ readonly adminId: string } | undefined> {
  const [row] = await tx
    .select({ adminId: sessions.adminId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .for('no key update');
  return row;
}

/** Revokes one session; true only if THIS call revoked it (one platform.auth.session_revoked). */
export async function revokePlatformSession(
  tx: Tx,
  sessionId: string,
  reason: PlatformSessionRevokeReason,
): Promise<boolean> {
  const revoked = await tx
    .update(sessions)
    .set({ revokedAt: NOW, revokeReason: reason, updatedAt: NOW })
    .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });
  return revoked.length === 1;
}

/** Revokes every live session of an admin (CLI password / TOTP reset, disabling) under the admin
 * row lock, taken here (cheap when the caller already holds it), so no login adds a session
 * meanwhile; returns the ids THIS call revoked, sorted. Sessions are locked in id order, so two
 * bulk revocations cannot deadlock; already expired ones are left as they are. */
export async function revokeAdminSessions(
  tx: Tx,
  adminId: string,
  reason: PlatformSessionRevokeReason,
): Promise<string[]> {
  await lockAdmin(tx, adminId);
  const { rows } = await tx.execute<{ id: string }>(sql`
    UPDATE platform_sessions SET revoked_at = now(), revoke_reason = ${reason}, updated_at = now()
     WHERE revoked_at IS NULL AND id IN (
             SELECT id FROM platform_sessions
              WHERE admin_id = ${adminId}::uuid AND revoked_at IS NULL
                AND idle_expires_at > now() AND expires_at > now()
              ORDER BY id FOR NO KEY UPDATE)
    RETURNING id`);
  return rows.map((row) => row.id).sort();
}
