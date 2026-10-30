// Password login (S1-07f; US-TEN-01, 02, US-AUD-01; issue #194; CLAUDE.md invariants 1, 7, 8).
// No route here (S1-07i): login() takes the host's tenant and the trusted client IP, and returns a
// closed outcome the controller maps to 200 / 401 AUTH_INVALID_CREDENTIALS / 429 + Retry-After.
//
// Order (issue #194): (1) the IP limit FIRST (LoginLimiter.admit reserves the attempt; only a
// window's first refusal is audited, as rate_limited); (2) an argon2 slot (ARGON2_CONCURRENCY
// running, ARGON2_QUEUE_MAX waiting: a full queue or an aborted request ends at once, no DB work);
// (3) a read of always the same three statements (tenant status, the active user's credential, the
// identifier's holder for the audit reason; a malformed identifier reads a sentinel); (4) exactly
// ONE argon2 verification outside any transaction, the dummy for an unknown, invited, disabled or
// locked account, a suspended tenant or a malformed identifier; (5) one write transaction of the
// SAME shape on every failure path (tenant status, lock users then user_credentials, one lockout
// UPDATE, aimed at a sentinel id when there is no credential), re-checking user, hash and tenant.
// Only a wrong password on an account unlocked at the read, in an active tenant, is counted. A
// success creates the session with its first refresh token, stamps last_login_at and writes
// auth.login_succeeded, all or nothing; a failure commits, then auth.login_failed is written
// standalone, then `invalid` is returned. (6) After a success commits: sign the access token, then
// concurrently, best effort, forgive the IP reservation and request the token cleanup.
// OTP (S1-11d): when the tenant's settings.loginOtp is not 'off' (absent = off; an invalid explicit
// value counts as on: never a bypass) a correct password is only the first step. Inside the same
// write transaction OtpService.issue creates the challenge and delivers the code; NO session,
// token, lockout reset, last_login or auth.login_succeeded exists until OtpService.verify (method
// password_otp). The password step writes no audit (it is neither a login nor a failure) and does
// not forgive the IP reservation, so password-correct logins stay bounded per IP (no OTP flooding).
// No usable channel: OtpChannelUnavailableError (503 OTP_CHANNEL_UNAVAILABLE), transaction rolled
// back, never a password-only fallback. 'off' never touches the channel.
// Audit never holds the identifier: its kind (phone/email), the user id when one matched, a reason.
import { parseLoginIdentifier } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { SESSION_DEVICE_LABEL_MAX, tenants, users } from '../../db/schema/index.js';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import {
  ANONYMOUS_LOGIN_FAILURES,
  type AuditContext,
  type AuditEntryOf,
} from '../audit/audit-entry.js';
import type { AuditWriter } from '../audit/audit-writer.js';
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
import { OtpChannelUnavailableError } from './otp-channel.js';
import type { OtpService } from './otp.service.js';
import { enqueueTokenCleanup } from './token-cleanup.job.js';
import { generateRefreshToken, signAccessToken } from './token.service.js';

/** argon2 calls running at once; the image sets UV_THREADPOOL_SIZE above it (api.Dockerfile). */
export const ARGON2_CONCURRENCY = 4;
/** Logins waiting for an argon2 slot; beyond it a login is refused at once (LoginBusyError). */
export const ARGON2_QUEUE_MAX = 64;
const SENTINEL_ID = '00000000-0000-0000-0000-000000000000';
// Never a stored email (users_email_format forbids whitespace): matches no row.
const SENTINEL_IDENTIFIER = { kind: 'email', email: 'no such user' } as const;

/** Too many logins wait for argon2: refuse at once (503), no hashing, no database work. */
export class LoginBusyError extends Error {
  override readonly name = 'LoginBusyError';
  override readonly message = 'too many logins are in progress';
}
/** The request was aborted (client gone) while it waited for an argon2 slot. */
export class LoginAbortedError extends Error {
  override readonly name = 'LoginAbortedError';
  override readonly message = 'the login was aborted';
}

/** A FIFO semaphore: at most `limit` holders, at most `maxWaiting` waiters. */
export class Semaphore {
  #running = 0;
  readonly #waiting: (() => void)[] = [];
  constructor(
    private readonly limit: number,
    private readonly maxWaiting = Infinity,
  ) {}

  /** A slot (call the returned release once); LoginBusyError / LoginAbortedError otherwise. */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new LoginAbortedError();
    if (this.#running < this.limit) this.#running++;
    else if (this.#waiting.length >= this.maxWaiting) throw new LoginBusyError();
    else {
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          signal?.removeEventListener('abort', abort);
          resolve();
        };
        const abort = () => {
          this.#waiting.splice(this.#waiting.indexOf(go), 1);
          reject(new LoginAbortedError());
        };
        this.#waiting.push(go);
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiting.shift(); // the slot passes on, or frees
      return next ? next() : void this.#running--;
    };
  }
}

/** Of the process-wide ARGON2_CONCURRENCY / ARGON2_QUEUE_MAX, reserved for the Super Admin login
 * (PlatformLoginService, S1-15m): a flood of tenant logins never locks it out. */
export const PLATFORM_ARGON2_CONCURRENCY = 1;
export const PLATFORM_ARGON2_QUEUE_MAX = 4;
/** The tenant LoginService's argon2 slots: the rest of the process-wide bound. */
export const ARGON2_SLOTS = new Semaphore(
  ARGON2_CONCURRENCY - PLATFORM_ARGON2_CONCURRENCY,
  ARGON2_QUEUE_MAX - PLATFORM_ARGON2_QUEUE_MAX,
);
/** The Super Admin login's own slots; together with ARGON2_SLOTS never above the process bound. */
export const PLATFORM_ARGON2_SLOTS = new Semaphore(
  PLATFORM_ARGON2_CONCURRENCY,
  PLATFORM_ARGON2_QUEUE_MAX,
);

export interface LoginContext extends AuditContext {
  /** The tenant of the request host (never from the body). */
  readonly tenantId: string;
  /** Trusted client IP (S1-02). */
  readonly ip: string;
  /** From the User-Agent ("iPhone · Safari"); trimmed and cut to 80 characters, empty is none. */
  readonly deviceLabel?: string;
  /** The request's abort signal: a login still waiting for argon2 is dropped when it fires. */
  readonly signal?: AbortSignal;
}

/** expiresIn: access-token seconds; refreshToken: for the cookie only (never logged, stored or
 * audited); refreshExpiresAt: the cookie's expiry, the session's idle expiry. */
export interface IssuedTokens {
  readonly accessToken: string;
  readonly expiresIn: number;
  readonly refreshToken: string;
  readonly refreshExpiresAt: Date;
  readonly sessionId: string;
  readonly userId: string;
}

export type LoginOutcome =
  | ({ readonly kind: 'success' } & IssuedTokens)
  /** 401 AUTH_INVALID_CREDENTIALS, whatever the reason. */
  | { readonly kind: 'invalid' }
  /** Password right, tenant OTP on: no session yet; the code went to the channel (S1-11d). */
  | { readonly kind: 'otp_required'; readonly challengeId: string; readonly expiresAt: Date }
  /** 429 AUTH_TOO_MANY_ATTEMPTS with Retry-After. LoginLimiterError and LoginBusyError are 503. */
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number };

type Reason = NonNullable<NonNullable<AuditEntryOf<'auth.login_failed'>['after']>['reason']>;
type Failure = { readonly reason: Reason; readonly userId?: string };

export type BestEffortFailure = 'AUTH_FORGIVE_FAILED' | 'AUTH_CLEANUP_ENQUEUE_FAILED';

export interface LoginDeps {
  readonly passwords: PasswordService;
  readonly limiter: LoginLimiter;
  readonly audit: AuditWriter;
  readonly auth: ApiAuthConfig;
  /** Absent: a tenant with OTP on fails closed (OtpChannelUnavailableError). */
  readonly otp?: Pick<OtpService, 'issue'>;
  readonly onBestEffortFailure?: (code: BestEffortFailure) => void;
}

/** Best-effort token cleanup request after a committed login or refresh: never throws (nor may
 * `onFailure`, which gets a code only). */
export async function requestTokenCleanup(
  tenantId: string,
  onFailure?: LoginDeps['onBestEffortFailure'],
): Promise<void> {
  await enqueueTokenCleanup(tenantId).then(
    () => undefined,
    () => onFailure?.('AUTH_CLEANUP_ENQUEUE_FAILED'),
  );
}

/** The stored form of a device label, or undefined (session.device_label is 1..80 characters). */
export function deviceLabelOf(label: string | undefined): string | undefined {
  const cut = [...(label ?? '').trim()].slice(0, SESSION_DEVICE_LABEL_MAX).join('').trim();
  return cut === '' ? undefined : cut;
}

/** Whether the tenant of the transaction is active (an absent tenant is not) and whether it
 * requires the login OTP: anything but an absent or explicit 'off' (fail closed). One statement. */
async function tenantGate(tx: Tx, tenantId: string) {
  const [row] = await tx
    .select({ s: tenants.status, settings: tenants.settings })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  const mode = (row?.settings as Record<string, unknown> | undefined)?.loginOtp;
  return { active: row?.s === 'active', otpRequired: mode !== undefined && mode !== 'off' };
}

/** Who holds an identifier, any status (for the audit reason only; never user_credentials). */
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
  readonly #slots = ARGON2_SLOTS;
  constructor(private readonly deps: LoginDeps) {}

  /** One password login attempt on the host's tenant (see the header for the order). */
  async login(
    ctx: LoginContext,
    body: { readonly identifier: string; readonly password: string },
  ): Promise<LoginOutcome> {
    const { limiter, passwords, auth, audit, otp } = this.deps;
    const admission = await limiter.admit(ctx.tenantId, ctx.ip);
    if (!admission.allowed) {
      if (admission.firstRefusal) await this.#audit(ctx, undefined, { reason: 'rate_limited' });
      return { kind: 'rate_limited', retryAfterSeconds: admission.retryAfterSeconds };
    }
    let release: () => void;
    try {
      release = await this.#slots.acquire(ctx.signal);
    } catch (error) {
      await limiter.forgive(admission.ticket); // not an attempt: nothing was checked
      throw error;
    }
    const identifier = parseLoginIdentifier(body.identifier);
    let read;
    let verified: boolean;
    try {
      read = await withTenant(ctx.tenantId, async (tx) => ({
        active: (await tenantGate(tx, ctx.tenantId)).active,
        credential: await findLoginCredential(tx, identifier ?? SENTINEL_IDENTIFIER),
        holder: await holderOf(tx, identifier ?? SENTINEL_IDENTIFIER),
      }));
      const { credential } = read;
      const lockedAtRead = credential !== undefined && isLocked(credential, credential.now);
      const target = read.active && !lockedAtRead ? credential?.passwordHash : undefined;
      verified = await passwords.verify(target, body.password);
    } finally {
      release();
    }
    const credential = read.active && identifier ? read.credential : undefined;
    const lockedAtRead = credential !== undefined && isLocked(credential, credential.now);
    const refresh = generateRefreshToken();
    const deviceLabel = deviceLabelOf(ctx.deviceLabel);
    type Committed =
      | { failure: Failure }
      | { session: SessionTimes }
      | { otp: { challengeId: string; expiresAt: Date } };
    const result = await withTenant(ctx.tenantId, async (tx): Promise<Committed> => {
      const { active: tenantNow, otpRequired } = await tenantGate(tx, ctx.tenantId);
      const locked = await lockLoginCredential(tx, credential?.userId ?? SENTINEL_ID);
      if (credential === undefined || locked === undefined) {
        await saveLockoutState(tx, SENTINEL_ID, RESET_LOCKOUT_STATE); // same shape, changes nothing
        return { failure: this.#withoutCredential(read, identifier, credential?.userId) };
      }
      const { state, cleared } = clearExpiredLock(locked, locked.now);
      if (cleared) {
        const after = { lockoutLevel: state.lockoutLevel };
        const entry = {
          actor: { kind: 'system' as const },
          objectId: locked.userId,
          after,
          context: ctx,
        };
        await audit.record(tx, { action: 'auth.lockout_cleared', ...entry } as const);
      }
      const ok = verified && tenantNow && locked.passwordHash === credential.passwordHash;
      if (!ok || lockedAtRead || isLocked(state, locked.now)) {
        const counts = !ok && tenantNow && !lockedAtRead && !isLocked(state, locked.now);
        await saveLockoutState(
          tx,
          locked.userId,
          counts ? nextFailureState(state, locked.now, auth.lockout).state : state,
        );
        if (!tenantNow) return { failure: { reason: 'tenant_suspended' } };
        const reason = counts ? 'invalid_credentials' : 'locked';
        return { failure: { reason, userId: locked.userId } };
      }
      if (otpRequired) {
        if (!otp) throw new OtpChannelUnavailableError();
        await saveLockoutState(tx, locked.userId, state); // reset only after the OTP succeeds
        return { otp: await otp.issue(tx, { tenantId: ctx.tenantId, userId: locked.userId }) };
      }
      await saveLockoutState(tx, locked.userId, RESET_LOCKOUT_STATE);
      const session = await createSession(
        tx,
        {
          userId: locked.userId,
          refreshTokenDigest: refresh.digest,
          ...(deviceLabel ? { deviceLabel } : {}),
          ip: ctx.ip,
        },
        {
          idleSeconds: auth.refreshIdleTtlSeconds,
          absoluteSeconds: auth.refreshAbsoluteTtlSeconds,
        },
      );
      await tx
        .update(users)
        .set({ lastLoginAt: sql`now()` })
        .where(eq(users.id, locked.userId));
      await audit.record(tx, {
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
    }).catch(async (error: unknown) => {
      // Right password, no channel: not a failed attempt (the 503 is ours); give the slot back.
      if (error instanceof OtpChannelUnavailableError) {
        await limiter.forgive(admission.ticket).catch(() => undefined);
      }
      throw error;
    });
    if ('otp' in result) return { kind: 'otp_required', ...result.otp };
    if ('failure' in result) {
      await this.#audit(ctx, identifier?.kind, result.failure);
      return { kind: 'invalid' };
    }
    const { session } = result;
    const accessToken = await signAccessToken(auth, {
      tid: ctx.tenantId,
      sub: session.userId,
      sid: session.sessionId,
    });
    await Promise.allSettled([
      limiter.forgive(admission.ticket).then((ok) => {
        if (!ok) this.deps.onBestEffortFailure?.('AUTH_FORGIVE_FAILED');
      }),
      requestTokenCleanup(ctx.tenantId, this.deps.onBestEffortFailure),
    ]);
    return {
      kind: 'success',
      accessToken,
      expiresIn: auth.accessTokenTtlSeconds,
      refreshToken: refresh.token,
      refreshExpiresAt: session.idleExpiresAt,
      sessionId: session.sessionId,
      userId: session.userId,
    };
  }

  /** The reason of a failure without a usable credential (the user may have changed meanwhile). */
  #withoutCredential(
    read: { active: boolean; holder?: { id: string; status: string } },
    identifier: unknown,
    lostUserId: string | undefined,
  ): Failure {
    if (!read.active) return { reason: 'tenant_suspended' };
    if (identifier === undefined) return { reason: 'malformed_identifier' };
    if (lostUserId) return { reason: 'disabled', userId: lostUserId }; // disabled meanwhile
    const holder = read.holder;
    if (holder === undefined) return { reason: 'unknown_user' };
    // An active user without a credential row has no password to match: a plain failure.
    const reason = holder.status === 'active' ? 'invalid_credentials' : (holder.status as Reason);
    return { reason, userId: holder.id };
  }

  /** The standalone failure audit, after any failed transaction has settled. */
  async #audit(ctx: LoginContext, kind: 'phone' | 'email' | undefined, f: Failure) {
    const anonymous = ANONYMOUS_LOGIN_FAILURES.includes(f.reason);
    const named = f.reason !== 'malformed_identifier' && f.reason !== 'rate_limited';
    await this.deps.audit.recordStandalone(ctx.tenantId, {
      action: 'auth.login_failed',
      actor: { kind: 'anonymous' },
      ...(f.userId && !anonymous ? { objectId: f.userId } : {}),
      after: {
        method: 'password',
        reason: f.reason,
        ...(kind && named ? { identifierKind: kind } : {}),
      },
      context: ctx,
    });
  }
}
