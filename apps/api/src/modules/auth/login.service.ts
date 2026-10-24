// Password login (S1-07f; US-TEN-01, 02, US-AUD-01; issue #194; CLAUDE.md invariants 1, 7, 8).
// No route here (S1-07i): login() takes the host's tenant and the trusted client IP, and returns a
// closed outcome the controller maps to 200 / 401 AUTH_INVALID_CREDENTIALS / 429 + Retry-After.
//
// Order (issue #194):
// 1. IP limit FIRST (LoginLimiter.admit reserves the attempt), before any lookup or argon2 work.
// 2. A short read: is the tenant active, whose credential (active users only) is this identifier.
// 3. Exactly ONE argon2 verification, outside any transaction and lock, bounded by a semaphore
//    (ARGON2_CONCURRENCY): against the stored hash, or the dummy for an unknown, invited, disabled
//    or locked account, a suspended tenant or a malformed identifier. Every refusal is the same
//    `invalid` outcome after the same work: the account lock is judged AFTER verification.
// 4. One transaction: lock users, then user_credentials (lockLoginCredential), re-check the user is
//    active and the hash unchanged, apply the lockout transition. A success also checks the tenant
//    again, creates the session and its first refresh token, stamps last_login_at and writes
//    auth.login_succeeded: all or nothing; tokens leave only after the commit. A failure commits its
//    counters (and auth.lockout_cleared when an expired lock was cleared), then auth.login_failed is
//    written standalone (AuditWriter.recordStandalone), and only then is `invalid` returned.
// 5. After commit, best effort: forgive the IP reservation (success only) and enqueue the tenant's
//    token cleanup (enqueueTokenCleanup, its own short transaction); failures are reported to
//    `onBestEffortFailure` (a code, never data) and ignored.
// Audit never holds the identifier: only its kind (phone/email), the user id when one matched, and
// a closed reason.
import { parseLoginIdentifier } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { tenants, users } from '../../db/schema/index.js';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import type { AuditContext } from '../audit/audit-entry.js';
import {
  clearExpiredLock,
  findLoginCredential,
  isLocked,
  lockLoginCredential,
  nextFailureState,
  RESET_LOCKOUT_STATE,
  saveLockoutState,
} from './credentials.repository.js';
import type { LoginLimiter } from './login-limiter.js';
import type { PasswordService } from './password.service.js';
import { createSession, type SessionTimes } from './sessions.repository.js';
import { enqueueTokenCleanup } from './token-cleanup.job.js';
import { generateRefreshToken, signAccessToken } from './token.service.js';

/** argon2 calls running at once (libuv's default thread pool is 4); the rest wait their turn. */
export const ARGON2_CONCURRENCY = 4;

/** A FIFO semaphore: at most `limit` tasks run at once. */
export class Semaphore {
  #running = 0;
  readonly #waiting: (() => void)[] = [];
  constructor(private readonly limit: number) {}
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#running >= this.limit) await new Promise<void>((go) => this.#waiting.push(go));
    else this.#running++;
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running--;
    }
  }
}

export interface LoginContext extends AuditContext {
  /** The tenant of the request host (never from the body). */
  readonly tenantId: string;
  /** Trusted client IP (S1-02). */
  readonly ip: string;
  /** From the User-Agent ("iPhone · Safari"), 1..80 characters. */
  readonly deviceLabel?: string;
}

export interface IssuedTokens {
  readonly accessToken: string;
  /** Seconds the access token lives. */
  readonly expiresIn: number;
  /** For the refresh cookie only: never logged, stored or audited. */
  readonly refreshToken: string;
  /** Cookie expiry: the session's idle expiry. */
  readonly refreshExpiresAt: Date;
  readonly sessionId: string;
  readonly userId: string;
}

export type LoginOutcome =
  | ({ readonly kind: 'success' } & IssuedTokens)
  /** 401 AUTH_INVALID_CREDENTIALS, whatever the reason. */
  | { readonly kind: 'invalid' }
  /** 429 AUTH_TOO_MANY_ATTEMPTS with Retry-After. A LoginLimiterError (Redis down) is a 503. */
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number };

type FailReason = 'invalid_credentials' | 'locked' | 'disabled' | 'invited' | 'unknown_user';
type Failure = {
  reason: FailReason | 'malformed_identifier' | 'tenant_suspended';
  userId?: string;
};

export type BestEffortFailure = 'AUTH_FORGIVE_FAILED' | 'AUTH_CLEANUP_ENQUEUE_FAILED';

export interface LoginDeps {
  readonly passwords: PasswordService;
  readonly limiter: LoginLimiter;
  readonly audit: AuditWriter;
  readonly auth: ApiAuthConfig;
  readonly onBestEffortFailure?: (code: BestEffortFailure) => void;
}

const report = (to: LoginDeps['onBestEffortFailure'], code: BestEffortFailure) => {
  try {
    to?.(code);
  } catch {
    // reporting must not fail the request
  }
};

/** Best-effort token cleanup request after a committed login or refresh: never throws. */
export async function requestTokenCleanup(
  tenantId: string,
  onFailure?: LoginDeps['onBestEffortFailure'],
): Promise<void> {
  try {
    await enqueueTokenCleanup(tenantId);
  } catch {
    report(onFailure, 'AUTH_CLEANUP_ENQUEUE_FAILED');
  }
}

/** Status of the tenant of the transaction; an absent tenant reads as suspended. */
const tenantActive = async (tx: Tx, tenantId: string) => {
  const [row] = await tx
    .select({ status: tenants.status })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return row?.status === 'active';
};

/** Who holds an identifier that has no usable credential: for the audit reason only. */
async function holderOf(tx: Tx, identifier: NonNullable<ReturnType<typeof parseLoginIdentifier>>) {
  const match =
    identifier.kind === 'phone'
      ? eq(users.phoneE164, identifier.phoneE164)
      : eq(users.email, identifier.email);
  const [row] = await tx
    .select({ id: users.id, status: users.status })
    .from(users)
    .where(match)
    .orderBy(sql`${users.status} = 'disabled'`, users.id)
    .limit(1);
  return row;
}

export class LoginService {
  readonly #slots = new Semaphore(ARGON2_CONCURRENCY);
  constructor(private readonly deps: LoginDeps) {}

  /** One password login attempt on the host's tenant (see the header for the order). */
  async login(
    ctx: LoginContext,
    body: { readonly identifier: string; readonly password: string },
  ): Promise<LoginOutcome> {
    const admission = await this.deps.limiter.admit(ctx.tenantId, ctx.ip);
    if (!admission.allowed) {
      return { kind: 'rate_limited', retryAfterSeconds: admission.retryAfterSeconds };
    }
    const identifier = parseLoginIdentifier(body.identifier);
    const found = await withTenant(ctx.tenantId, async (tx) => {
      if (!(await tenantActive(tx, ctx.tenantId)))
        return { failure: { reason: 'tenant_suspended' } };
      if (identifier === undefined) return { failure: { reason: 'malformed_identifier' } };
      const credential = await findLoginCredential(tx, identifier);
      if (credential !== undefined) return { credential };
      const holder = await holderOf(tx, identifier);
      // An active user without a credential row has no password to match: a plain failure.
      const reason =
        holder === undefined
          ? 'unknown_user'
          : holder.status === 'active'
            ? 'invalid_credentials'
            : holder.status;
      return { failure: { reason, ...(holder ? { userId: holder.id } : {}) } as Failure };
    });
    const credential = 'credential' in found ? found.credential : undefined;
    const usable = credential !== undefined && !isLocked(credential, credential.now);
    const verified = await this.#slots.run(() =>
      this.deps.passwords.verify(usable ? credential.passwordHash : undefined, body.password),
    );
    if (credential === undefined) {
      return this.#fail(ctx, identifier?.kind, (found as { failure: Failure }).failure);
    }
    const refresh = generateRefreshToken();
    type Committed = { failure: Failure } | { session: SessionTimes };
    const result = await withTenant(ctx.tenantId, async (tx): Promise<Committed> => {
      const locked = await lockLoginCredential(tx, credential.userId);
      if (locked === undefined) return { failure: { reason: 'disabled' as const } };
      const { state, cleared } = clearExpiredLock(locked, locked.now);
      if (cleared) await this.#lockoutCleared(tx, ctx, locked.userId, state.lockoutLevel);
      const ok =
        verified &&
        locked.passwordHash === credential.passwordHash &&
        !isLocked(state, locked.now) &&
        (await tenantActive(tx, ctx.tenantId));
      if (!ok) {
        if (isLocked(state, locked.now)) return { failure: { reason: 'locked' as const } };
        await saveLockoutState(
          tx,
          locked.userId,
          nextFailureState(state, locked.now, this.deps.auth.lockout).state,
        );
        return { failure: { reason: 'invalid_credentials' as const } };
      }
      await saveLockoutState(tx, locked.userId, RESET_LOCKOUT_STATE);
      const session = await createSession(
        tx,
        {
          userId: locked.userId,
          refreshTokenDigest: refresh.digest,
          ...(ctx.deviceLabel ? { deviceLabel: ctx.deviceLabel } : {}),
          ip: ctx.ip,
        },
        {
          idleSeconds: this.deps.auth.refreshIdleTtlSeconds,
          absoluteSeconds: this.deps.auth.refreshAbsoluteTtlSeconds,
        },
      );
      await tx
        .update(users)
        .set({ lastLoginAt: sql`now()` })
        .where(eq(users.id, locked.userId));
      await this.deps.audit.record(tx, {
        action: 'auth.login_succeeded',
        actor: { kind: 'user', id: locked.userId },
        objectId: locked.userId,
        after: {
          method: 'password',
          identifierKind: identifier!.kind,
          sessionId: session.sessionId,
        },
        context: ctx,
      });
      return { session };
    });
    if ('failure' in result) {
      return this.#fail(ctx, identifier?.kind, { ...result.failure, userId: credential.userId });
    }
    const { session } = result;
    const accessToken = await signAccessToken(this.deps.auth, {
      tid: ctx.tenantId,
      sub: session.userId,
      sid: session.sessionId,
    });
    if (!(await this.deps.limiter.forgive(admission.ticket))) this.#report('AUTH_FORGIVE_FAILED');
    await requestTokenCleanup(ctx.tenantId, this.deps.onBestEffortFailure);
    return {
      kind: 'success',
      accessToken,
      expiresIn: this.deps.auth.accessTokenTtlSeconds,
      refreshToken: refresh.token,
      refreshExpiresAt: session.idleExpiresAt,
      sessionId: session.sessionId,
      userId: session.userId,
    };
  }

  async #lockoutCleared(tx: Tx, ctx: AuditContext, userId: string, lockoutLevel: number) {
    await this.deps.audit.record(tx, {
      action: 'auth.lockout_cleared',
      actor: { kind: 'system' },
      objectId: userId,
      after: { lockoutLevel },
      context: ctx,
    });
  }

  /** The standalone failure audit (after the failed transaction settled), then `invalid`. */
  async #fail(
    ctx: LoginContext,
    kind: 'phone' | 'email' | undefined,
    f: Failure,
  ): Promise<LoginOutcome> {
    const anonymous = f.reason === 'unknown_user' || f.reason === 'malformed_identifier';
    await this.deps.audit.recordStandalone(ctx.tenantId, {
      action: 'auth.login_failed',
      actor: { kind: 'anonymous' },
      ...(f.userId && !anonymous ? { objectId: f.userId } : {}),
      after: {
        method: 'password',
        reason: f.reason,
        ...(kind && f.reason !== 'malformed_identifier' ? { identifierKind: kind } : {}),
      },
      context: ctx,
    });
    return { kind: 'invalid' };
  }

  #report(code: BestEffortFailure): void {
    report(this.deps.onBestEffortFailure, code);
  }
}
