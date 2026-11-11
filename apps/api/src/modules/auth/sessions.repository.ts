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
// Lock order, shared by every writer of these rows: users (credentials.repository.ts) ->
// user_credentials -> user_sessions -> refresh_tokens. Rotation and logout lock the user_sessions
// row first (FOR NO KEY UPDATE), then touch its refresh_tokens rows. revokeUserSessions (disable,
// password change, sign out the others) takes the users row lock itself (a no-op when the caller
// holds it already via lockLoginCredential or the S1-09 disable path): then no login can add a
// session to that user between the sweep and the commit, and the order above holds.
//
// Reuse detection is strict, server-side, with no grace window: two refreshes with one token
// serialise on the session row; the first rotates, the second finds the token used and revokes the
// session (refresh_reuse). A used token is reuse whatever its own expiry, as long as the session is
// live; only an UNUSED expired token is merely `expired`. Rotation marks the old token used and
// never deletes it, so replay stays detectable until the cleanup job (S1-06) removes expired rows.
// The web client (S1-17) must therefore serialise refresh across tabs and the service worker (Web
// Locks API, one lock name per tenant), or a legitimate concurrent refresh logs the user out.
// Revocation is final (trigger keep_once_set keeps the first revoked_at / reason): revoke functions
// report what THIS call revoked, so exactly one state-transition audit is written.
// Only digests (SHA-256, token.service.ts) reach these functions: never a raw token.
// S3-14b (US-PUSH-02, brainstorm §2 direction B): each revocation deletes the push subscriptions
// of exactly the sessions it revoked, right after its UPDATE (lock order: ... -> push_subscriptions).
import { and, eq, inArray, isNull, ne, type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import {
  refreshTokens,
  SESSION_REVOKE_REASONS,
  tenants,
  users,
  userSessions,
} from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { deleteSessionPushSubscriptions } from '../push/push-subscriptions.repository.js';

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
  await insertRefreshToken(tx, sessionId, session.refreshTokenDigest);
  return { sessionId, userId: session.userId, ...created! };
}

/** Issues a token expiring exactly (to the microsecond) with the session's current idle expiry,
 * copied in SQL: no round trip through a millisecond JS Date. */
async function insertRefreshToken(tx: Tx, sessionId: string, digest: Buffer): Promise<void> {
  const { rowCount } = await tx.execute(sql`
    INSERT INTO refresh_tokens (id, tenant_id, session_id, token_hash, issued_at, expires_at)
    SELECT ${uuidv7()}::uuid, s.tenant_id, s.id, ${digest}::bytea, now(), s.idle_expires_at
      FROM user_sessions s
     WHERE s.id = ${sessionId}::uuid`);
  if (rowCount !== 1) throw new Error('refresh token not issued: session missing');
}

/** THE liveness rule of a session ROW, judged by the database clock: not revoked, neither its idle
 * nor its absolute expiry passed. Pure on the session row (no tenant): bulk revocation (disable a
 * user, password change) must also reach the sessions of a suspended tenant. */
export const SESSION_LIVE = sql<boolean>`(${userSessions.revokedAt} IS NULL
  AND ${userSessions.idleExpiresAt} > now() AND ${userSessions.expiresAt} > now())`;

/** The tenant's side (S1-16m; Q-19 (a)): the tenant is `active` and has not cut the session off
 * (created at or before tenants.session_cutoff_at: void forever, also after reactivation and also
 * before any durable revocation ran). Plain text with explicit table names on purpose: a Drizzle
 * column reference renders WITHOUT its table inside a single-table query, which inside this
 * subquery would read tenants.created_at. Only for queries FROM user_sessions (unaliased). */
export const SESSION_TENANT_OK = sql<boolean>`EXISTS (SELECT 1 FROM tenants AS st
  WHERE st.id = user_sessions.tenant_id AND st.status = 'active'
    AND (st.session_cutoff_at IS NULL OR user_sessions.created_at > st.session_cutoff_at))`;

/** A session a request may use or refresh: live AND its tenant lets it (lockSession, listings). */
export const SESSION_USABLE = sql<boolean>`(${SESSION_LIVE} AND ${SESSION_TENANT_OK})`;

/** Like lockSession, but the row is locked ONLY if it belongs to `userId` (tenant by RLS): a
 * session of another user is neither locked nor revealed. */
export async function lockUserSession(tx: Tx, userId: string, sessionId: string) {
  const [row] = await tx
    .select({ sessionId: userSessions.id, live: SESSION_USABLE })
    .from(userSessions)
    .where(and(eq(userSessions.id, sessionId), eq(userSessions.userId, userId)))
    .for('no key update');
  return row;
}

/** The session row under lock (session-first order), with SESSION_USABLE; undefined if none. */
export async function lockSession(tx: Tx, sessionId: string) {
  const [row] = await tx
    .select({
      sessionId: userSessions.id,
      userId: userSessions.userId,
      revokedAt: userSessions.revokedAt,
      live: SESSION_USABLE,
    })
    .from(userSessions)
    .where(eq(userSessions.id, sessionId))
    .for('no key update');
  return row;
}

/**
 * Whether the session behind a verified access token may serve this request (AuthGuard, S1-07h,
 * every authenticated request): the session exists for this user and is live (SESSION_LIVE), the
 * user is `active` and the tenant `active`. The database is the only source (owner decision on
 * #214: no Redis revocation marker, it would add a round trip and decide nothing). Errors
 * propagate: the guard answers 503 and never authenticates (fail closed). A short Redis positive
 * cache may come later, only if measurements need it.
 */
export async function isSessionActive(
  tx: Tx,
  principal: { readonly sub: string; readonly sid: string },
): Promise<boolean> {
  const match = and(eq(userSessions.id, principal.sid), eq(userSessions.userId, principal.sub))!;
  return (await activeSessions(tx, match)).length === 1;
}

export const LIVE_SESSION_IDS_MAX = 1_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The batch isSessionActive (S2-15 realtime): the sids it would accept, in one statement. Pairs
 * not of lower-case UUIDs are dropped (none: no query); over LIVE_SESSION_IDS_MAX: RangeError. */
export async function liveSessionIds(
  tx: Tx,
  sessions: readonly { readonly sub: string; readonly sid: string }[],
): Promise<Set<string>> {
  if (sessions.length > LIVE_SESSION_IDS_MAX) throw new RangeError('too many sessions');
  const pairs = sessions.filter((s) => UUID.test(s.sub) && UUID.test(s.sid));
  if (pairs.length === 0) return new Set();
  const ids = (key: 'sid' | 'sub') => sql`${`{${pairs.map((p) => p[key]).join(',')}}`}::uuid[]`;
  const rows = await activeSessions(
    tx,
    sql`(${userSessions.id}, ${userSessions.userId}) IN (SELECT p.sid, p.sub FROM unnest(${ids('sid')}, ${ids('sub')}) AS p(sid, sub))`,
  );
  return new Set(rows.map((row) => row.id));
}

/** THE active-session condition of both: `match`, live (SESSION_LIVE), the user `active`, the
 * tenant `active` and not cut off. */
function activeSessions(tx: Tx, match: SQL) {
  return tx
    .select({ id: userSessions.id })
    .from(userSessions)
    .innerJoin(
      users,
      and(eq(users.tenantId, userSessions.tenantId), eq(users.id, userSessions.userId)),
    )
    .innerJoin(tenants, eq(tenants.id, userSessions.tenantId))
    .where(
      and(
        match,
        SESSION_LIVE,
        eq(users.status, 'active'),
        // The tenant side, on the join (explicit tables): active and not cut off (Q-19 (a)).
        eq(tenants.status, 'active'),
        sql`(${tenants.sessionCutoffAt} IS NULL OR ${userSessions.createdAt} > ${tenants.sessionCutoffAt})`,
      ),
    );
}

export type RotationOutcome =
  /** No token with this digest in the tenant (never issued, cleaned up, or another tenant's). */
  | { readonly kind: 'unknown' }
  /** `revoked`: the session was already revoked. `expired`: the session, or the unused token, has
   * expired. Either way: log in again; nothing changed. */
  | { readonly kind: 'revoked' | 'expired'; readonly sessionId: string; readonly userId: string }
  /** The token had already been used and the session was live: THIS call revoked the session
   * (refresh_reuse; under the session lock nobody else can have), so the caller writes one
   * auth.session_revoked and commits before answering. */
  | { readonly kind: 'reused'; readonly sessionId: string; readonly userId: string }
  | ({ readonly kind: 'rotated' } & SessionTimes);

export interface RotationOptions {
  /** Sliding idle lifetime (ApiAuthConfig.refreshIdleTtlSeconds). */
  readonly idleSeconds: number;
  /** Trusted client IP of this refresh (S1-02): stored as the session's last_ip. */
  readonly ip?: string;
}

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
  options: RotationOptions,
): Promise<RotationOutcome> {
  // Shared lock of the tenant row (S1-16m): waits for a suspension in flight, as the login does.
  await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, TENANT)).for('share');
  const [token] = await tx
    .select({ id: refreshTokens.id, sessionId: refreshTokens.sessionId })
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, presented));
  if (token === undefined) return { kind: 'unknown' };
  const session = await lockSession(tx, token.sessionId);
  if (session === undefined) return { kind: 'unknown' }; // deleted meanwhile (cascade)
  const ids = { sessionId: session.sessionId, userId: session.userId };
  if (session.revokedAt !== null) return { kind: 'revoked', ...ids };
  if (!session.live) return { kind: 'expired', ...ids };
  // Under the session lock: only an unused, unexpired token is marked.
  const marked = await tx
    .update(refreshTokens)
    .set({ usedAt: NOW, updatedAt: NOW })
    .where(
      and(
        eq(refreshTokens.id, token.id),
        isNull(refreshTokens.usedAt),
        sql`${refreshTokens.expiresAt} > now()`,
      ),
    )
    .returning({ id: refreshTokens.id });
  if (marked.length === 0) {
    // Read after the lock: a used token is reuse even if it has expired since.
    const [state] = await tx
      .select({ usedAt: refreshTokens.usedAt })
      .from(refreshTokens)
      .where(eq(refreshTokens.id, token.id));
    if (state === undefined || state.usedAt === null) return { kind: 'expired', ...ids };
    await revokeSession(tx, session.sessionId, 'refresh_reuse');
    return { kind: 'reused', ...ids };
  }
  const [slidTimes] = await tx
    .update(userSessions)
    .set({
      idleExpiresAt: slid(options.idleSeconds),
      lastSeenAt: NOW,
      ...(options.ip === undefined ? {} : { lastIp: options.ip }),
      updatedAt: NOW,
    })
    .where(eq(userSessions.id, session.sessionId))
    .returning({ idleExpiresAt: userSessions.idleExpiresAt, expiresAt: userSessions.expiresAt });
  await insertRefreshToken(tx, session.sessionId, next);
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
  if (revoked.length === 1) await deleteSessionPushSubscriptions(tx, [sessionId]);
  return revoked.length === 1;
}

/** Revokes every unrevoked session of a user, except `exceptSessionId` when given (disable,
 * password change, "sign out the others": S1-09); returns the ids THIS call revoked (only those,
 * sorted), for one audit each. It takes the users row lock itself (a no-op when the caller holds it
 * already: lock order in the header), so no login adds a surviving session between the sweep and
 * the commit. A caller that also needs the RBAC revision or the credential takes them BEFORE. */
export async function revokeUserSessions(
  tx: Tx,
  userId: string,
  reason: SessionRevokeReason,
  exceptSessionId?: string,
): Promise<string[]> {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
  // Lock in id order first, so two bulk revocations of one user cannot deadlock.
  const locked = await tx
    .select({ id: userSessions.id })
    .from(userSessions)
    .where(
      and(
        eq(userSessions.userId, userId),
        SESSION_LIVE, // an expired session is not "newly revoked": no audit, no event
        exceptSessionId === undefined ? undefined : ne(userSessions.id, exceptSessionId),
      ),
    )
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
  await deleteSessionPushSubscriptions(tx, revoked.map((row) => row.id).sort());
  return revoked.map((row) => row.id).sort();
}
