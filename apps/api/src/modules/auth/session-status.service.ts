// Is the session behind an access token still usable? (S1-07e; US-TEN-03, 06, 07; erd.md §4;
// CLAUDE.md invariants 1 and 3). Called by the AuthGuard (S1-07h) on every authenticated request,
// after the JWT itself verified (token.service.ts).
//
// Two sources, never trusted the wrong way round:
// 1. Redis marker `revoked:<tenant>:<sid>`, written right AFTER a revocation commits (logout, reuse,
//    disable...), living as long as an access token can (ACCESS_TOKEN_TTL_SECONDS + clock
//    tolerance). Present: refused at once, no database work.
// 2. Absent (or Redis down, slow, evicted, restarted, or the marker write failed after commit): the
//    absence proves nothing. The database decides, on its own clock: the session exists for this
//    user, is not revoked, neither expiry has passed, the user is `active` and the tenant `active`.
//    If the database cannot answer, the request fails closed (SessionStatusUnavailableError: 503),
//    it is never authenticated.
// Every Redis call is bounded (AUTH_REDIS_OPTIONS: command timeout, no offline queue), so Redis
// trouble costs at most that bound before the database check.
import type { Redis, RedisOptions } from 'ioredis';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ACCESS_TOKEN_TTL_SECONDS } from '../../platform/config/auth.js';
import { withTenant } from '../../platform/db/index.js';
import { CLOCK_TOLERANCE_SECONDS } from './token.service.js';

/** How long a marker lives: as long as the longest-lived access token it must stop. */
export const REVOCATION_MARKER_TTL_SECONDS = ACCESS_TOKEN_TTL_SECONDS + CLOCK_TOLERANCE_SECONDS;
/** Redis client options for authentication (merge with redisOptions(config.redis)): a slow or
 * absent Redis fails a call within ~250 ms instead of queueing it. */
export const AUTH_REDIS_OPTIONS = {
  commandTimeout: 250,
  connectTimeout: 1_000,
  maxRetriesPerRequest: 0,
  enableOfflineQueue: false,
} as const satisfies RedisOptions;

const uuid = z.uuid();

/** The revocation marker of a session. */
export function revocationKey(tenantId: string, sessionId: string): string {
  if (!uuid.safeParse(tenantId).success || !uuid.safeParse(sessionId).success) {
    throw new TypeError('revocation key needs a tenant and a session UUID');
  }
  return `revoked:${tenantId.toLowerCase()}:${sessionId.toLowerCase()}`;
}

/** The database could not say whether the session is usable: fail closed (503), never allow. */
export class SessionStatusUnavailableError extends Error {
  override readonly name = 'SessionStatusUnavailableError';
  constructor() {
    super('the session status could not be checked');
  }
}

export interface SessionPrincipal {
  /** Tenant (the token's tid, already equal to the host's tenant). */
  readonly tid: string;
  /** User. */
  readonly sub: string;
  /** Session. */
  readonly sid: string;
}

export type SessionStatus = 'active' | 'revoked';

/** Whether the session is usable, from the database (authoritative), in its tenant. */
async function sessionActive(p: SessionPrincipal): Promise<boolean> {
  const { rows } = await withTenant(p.tid, (tx) =>
    tx.execute<{ ok: number }>(sql`
      SELECT 1 AS ok
        FROM user_sessions s
        JOIN users u ON u.tenant_id = s.tenant_id AND u.id = s.user_id
        JOIN tenants t ON t.id = s.tenant_id
       WHERE s.id = ${p.sid}::uuid AND s.user_id = ${p.sub}::uuid
         AND s.revoked_at IS NULL AND s.idle_expires_at > now() AND s.expires_at > now()
         AND u.status = 'active' AND t.status = 'active'`),
  );
  return rows.length === 1;
}

export class SessionStatusService {
  constructor(
    private readonly redis: Pick<Redis, 'exists' | 'set'>,
    private readonly isActive: (p: SessionPrincipal) => Promise<boolean> = sessionActive,
  ) {}

  /** `active` only when no marker refuses it AND the database confirms it. */
  async check(principal: SessionPrincipal): Promise<SessionStatus> {
    if (![principal.tid, principal.sub, principal.sid].every((v) => uuid.safeParse(v).success)) {
      return 'revoked';
    }
    try {
      if ((await this.redis.exists(revocationKey(principal.tid, principal.sid))) > 0) {
        return 'revoked';
      }
    } catch {
      // Redis unavailable: the database check below decides alone.
    }
    let active: boolean;
    try {
      active = await this.isActive(principal);
    } catch {
      throw new SessionStatusUnavailableError(); // the driver error is dropped (SQL, parameters)
    }
    return active ? 'active' : 'revoked';
  }

  /**
   * Writes the markers of sessions whose revocation has COMMITTED (never before: a rolled-back
   * revocation must not log anyone out). Best effort: false if Redis failed, and the database check
   * still refuses those sessions; the caller may log the code, never the ids.
   */
  async markRevoked(tenantId: string, sessionIds: readonly string[]): Promise<boolean> {
    const keys = sessionIds.map((sid) => revocationKey(tenantId, sid));
    try {
      await Promise.all(
        keys.map((key) => this.redis.set(key, '1', 'EX', REVOCATION_MARKER_TTL_SECONDS)),
      );
      return true;
    } catch {
      return false;
    }
  }
}
