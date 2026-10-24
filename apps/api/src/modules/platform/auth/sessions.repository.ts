// Super Admin sessions and refresh-token rotation (S1-15e; US-ADM-01; erd.md §5; CLAUDE.md
// invariants 1 (exception 3) and 7). platform_sessions / platform_refresh_tokens (migration 0020),
// with the rules of the tenant modules/auth/sessions.repository.ts minus the tenant: every function
// runs inside the caller's withPlatform transaction and never opens one; the caller writes the
// platform audit (platform.auth.*) in that same transaction. Times come from the database clock
// (now()); the idle expiry slides but never past the absolute one, LEAST(now() + idle, expires_at);
// a refresh token expires with the idle expiry it was issued under.
//
// Lock order, shared by every writer: platform_admins (admins.repository.ts) -> platform_sessions
// -> platform_refresh_tokens. Rotation and revocation lock the session row first (FOR NO KEY
// UPDATE). revokeAdminSessions (CLI resets, disabling) expects the admin row lock to be held
// already, so no login adds a session meanwhile.
//
// Reuse detection is strict, with no grace window: two refreshes with one token serialise on the
// session row; the first rotates (`UPDATE ... WHERE used_at IS NULL RETURNING`), the second finds
// the token used and revokes the session (refresh_reuse), which the caller audits and COMMITS
// before answering with an error. Used tokens are kept, so replay stays detectable. Revocation is
// final (keep_once_set): revoke functions report what THIS call revoked, for exactly one audit.
// Only SHA-256 digests reach these functions, never a raw token.
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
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

/** Creates a session and its first refresh token (both or neither: the caller's transaction). */
export async function createPlatformSession(
  tx: Tx,
  session: NewPlatformSession,
  lifetimes: SessionLifetimes,
): Promise<PlatformSessionTimes> {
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
  | { readonly kind: 'revoked' | 'expired'; readonly sessionId: string; readonly adminId: string }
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
    .select({ adminId: sessions.adminId, revokedAt: sessions.revokedAt, live: SESSION_LIVE })
    .from(sessions)
    .where(eq(sessions.id, token.sessionId))
    .for('no key update');
  if (session === undefined) return { kind: 'unknown' }; // deleted meanwhile (cascade)
  const ids = { sessionId: token.sessionId, adminId: session.adminId };
  if (session.revokedAt !== null) return { kind: 'revoked', ...ids };
  if (!session.live) return { kind: 'expired', ...ids };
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

/** Revokes every unrevoked session of an admin (CLI password / TOTP reset, disabling); returns the
 * ids THIS call revoked. Precondition: the caller holds the admin row lock (lockAdminByEmail or
 * lockLoginAdmin), so no login adds a session meanwhile. */
export async function revokeAdminSessions(
  tx: Tx,
  adminId: string,
  reason: PlatformSessionRevokeReason,
): Promise<string[]> {
  // Lock in id order first, so two bulk revocations cannot deadlock.
  const locked = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.adminId, adminId), isNull(sessions.revokedAt)))
    .orderBy(sessions.id)
    .for('no key update');
  if (locked.length === 0) return [];
  const revoked = await tx
    .update(sessions)
    .set({ revokedAt: NOW, revokeReason: reason, updatedAt: NOW })
    .where(
      and(
        inArray(
          sessions.id,
          locked.map((row) => row.id),
        ),
        isNull(sessions.revokedAt),
      ),
    )
    .returning({ id: sessions.id });
  return revoked.map((row) => row.id).sort();
}
