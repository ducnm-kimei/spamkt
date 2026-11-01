// Login OTP issuance, resend and verification (S1-11c, S1-11c2; US-TEN-04; CLAUDE.md invariants 1, 7, 8).
// Served by OtpController (POST /auth/otp/verify, /auth/otp/resend; S1-11e).
// verify() completes a login whose password step already issued a challenge: only a correct code
// creates the session, so no session, token or success audit exists before it.
//
// issue() (called by the password step, S1-11d, inside ITS transaction with users -> credentials
// already locked) creates the challenge and hands the code to the OtpChannel before the caller
// commits: a channel failure throws OtpChannelUnavailableError (-> 503 OTP_CHANNEL_UNAVAILABLE), the
// caller's transaction rolls back and no challenge exists. resend() mirrors verify()'s admission
// (IP, lock-free read, then the per-user `otp_resend` window, all before the locking transaction),
// rotates the code under the row lock and rolls the rotation back if delivery fails. The plaintext
// code lives in local variables only: never stored, logged or audited.
//
// verify() order: (1) limiter admission per client IP, then (2) a lock-free read of the challenge to learn
// the user and (3) admission per user, both BEFORE any digest work, fail closed (LoginLimiterError
// -> 503). Unknown, cross-tenant, expired, consumed, exhausted and stale challenges and wrong codes
// are all `invalid` (401 OTP_INVALID). (4) One transaction: lock users -> user_credentials ->
// challenge row (never a tenant or RBAC lock), re-check tenant, user and lockout, compare the
// keyed digest (bound to challenge, draft, current credential hash and resend count, so a changed
// password kills an outstanding code) in constant time. A wrong code is counted by
// recordWrongOtp and the transaction COMMITS (the failure is a returned value, never a throw),
// then auth.login_failed (method password_otp, reason otp_failed; tenant_suspended, disabled or
// locked when the account cannot log in, as LoginService; no code) is written standalone. A right code is
// consumed with the guarded UPDATE, then session, last_login_at and auth.login_succeeded follow in
// the same transaction, all or nothing. (5) After COMMIT: sign the access token, forgive the
// reservations, request the token cleanup (best effort).
import type { KeyObject } from 'node:crypto';
import { OTP_MAX_RESENDS } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { tenants, users } from '../../db/schema/index.js';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { ANONYMOUS_LOGIN_FAILURES } from '../audit/audit-entry.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import {
  isLocked,
  lockLoginCredential,
  RESET_LOCKOUT_STATE,
  saveLockoutState,
} from './credentials.repository.js';
import type { LoginLimiter, LoginTicket } from './login-limiter.js';
import {
  type BestEffortFailure,
  deviceLabelOf,
  type IssuedTokens,
  LoginAbortedError,
  type LoginContext,
  requestTokenCleanup,
} from './login.service.js';
import { type OtpChannel, OtpChannelUnavailableError } from './otp-channel.js';
import { digestOtpCode, generateOtpCode, otpCodeMatches, otpDigestKey } from './otp-crypto.js';
import {
  consumeOtpChallenge,
  createOtpChallenge,
  readOtpChallenge,
  recordWrongOtp,
  rotateOtpChallenge,
} from './otp.repository.js';
import { createSession, type SessionTimes } from './sessions.repository.js';
import { generateRefreshToken, signAccessToken } from './token.service.js';

export type OtpVerifyOutcome =
  | ({ readonly kind: 'success' } & IssuedTokens)
  /** 401 OTP_INVALID, whatever the reason. */
  | { readonly kind: 'invalid' }
  /** 429 AUTH_TOO_MANY_ATTEMPTS with Retry-After. LoginLimiterError is 503. */
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number };

export type OtpResendOutcome =
  | { readonly kind: 'sent'; readonly expiresAt: Date; readonly resendCount: number }
  /** 401 OTP_INVALID, whatever the reason. */
  | { readonly kind: 'invalid' }
  /** 429 OTP_RESEND_LIMIT: the challenge's own resend cap is spent. */
  | { readonly kind: 'resend_limit' }
  /** 429 AUTH_TOO_MANY_ATTEMPTS with Retry-After (IP window or per-user resend window). */
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number };

/** Bound on one delivery attempt: the transaction (and its locks) is held meanwhile. */
const OTP_DELIVERY_TIMEOUT_MS = 5000;

export interface OtpDeps {
  /** Admits per IP and per user (namespace `otp`); both reservations are forgiven on success. */
  readonly limiter: Pick<LoginLimiter, 'admit' | 'admitUser' | 'forgive'>;
  /** Namespace `otp_resend` (OTP_MAX_RESENDS per window), used through admitUser only. */
  readonly resendLimiter: Pick<LoginLimiter, 'admitUser' | 'forgive'>;
  /** Runtime: unavailableOtpChannel; only tests inject a working one. */
  readonly channel: OtpChannel;
  readonly audit: AuditWriter;
  readonly auth: ApiAuthConfig;
  /** Test seam: shortens OTP_DELIVERY_TIMEOUT_MS. */
  readonly deliveryTimeoutMs?: number;
  readonly onBestEffortFailure?: (code: BestEffortFailure) => void;
}

type FailReason = 'otp_failed' | 'tenant_suspended' | 'disabled' | 'locked';
type Committed =
  | { readonly kind: 'failed'; readonly userId?: string; readonly reason?: FailReason }
  | { readonly kind: 'session'; readonly session: SessionTimes };

export class OtpService {
  readonly #key: KeyObject;
  constructor(private readonly deps: OtpDeps) {
    this.#key = otpDigestKey(deps.auth.jwtSecret);
  }

  /** Creates the challenge for a user whose password was just verified and delivers the code.
   * Runs in the caller's tenant transaction; the credential hash bound into the digest is read
   * here from the locked credential row (lockLoginCredential), never taken from the caller. Throws OtpChannelUnavailableError when the channel is
   * unavailable or rejects: the caller's transaction must roll back (the throw does that). */
  async issue(
    tx: Tx,
    input: { readonly tenantId: string; readonly userId: string },
  ): Promise<{ readonly challengeId: string; readonly expiresAt: Date }> {
    const { channel } = this.deps;
    if (!channel.available) throw new OtpChannelUnavailableError();
    const locked = await lockLoginCredential(tx, input.userId);
    if (locked === undefined) throw new Error('OTP user has no active credential');
    const binding = {
      ...input,
      credentialHash: locked.passwordHash,
      challengeId: uuidv7(),
      sessionDraftId: uuidv7(),
      resendCount: 0,
    };
    const code = generateOtpCode();
    const created = await createOtpChallenge(tx, {
      tenantId: input.tenantId,
      userId: input.userId,
      id: binding.challengeId,
      sessionDraftId: binding.sessionDraftId,
      digest: digestOtpCode(this.#key, binding, code),
      channel: channel.key,
    });
    if (created === undefined) throw new Error('OTP user not found in tenant');
    await this.#deliver(input, binding.challengeId, code, created.expiresAt);
    return { challengeId: binding.challengeId, expiresAt: created.expiresAt };
  }

  async resend(
    ctx: LoginContext,
    body: { readonly challengeId: string },
  ): Promise<OtpResendOutcome> {
    const { limiter, resendLimiter, channel } = this.deps;
    if (!z.uuid().safeParse(body.challengeId).success) return { kind: 'invalid' };
    const ip = await limiter.admit(ctx.tenantId, ctx.ip);
    if (!ip.allowed) {
      if (ip.firstRefusal) await this.#failed(ctx, undefined, 'rate_limited');
      return { kind: 'rate_limited', retryAfterSeconds: ip.retryAfterSeconds };
    }
    // Past the IP reservation, an error (not a refusal) gives it back; refusals stay counted.
    const forgiveIp = () =>
      limiter
        .forgive(ip.ticket)
        .then((ok) => {
          if (!ok) this.deps.onBestEffortFailure?.('AUTH_FORGIVE_FAILED');
        })
        .catch(() => this.deps.onBestEffortFailure?.('AUTH_FORGIVE_FAILED'));
    let known;
    let user;
    try {
      known = await withTenant(ctx.tenantId, (tx) =>
        readOtpChallenge(tx, ctx.tenantId, body.challengeId, false),
      );
      if (known === undefined || !known.live) return { kind: 'invalid' };
      // No channel: refuse before spending the user's resend budget.
      if (!channel.available) throw new OtpChannelUnavailableError();
      user = await resendLimiter.admitUser(ctx.tenantId, known.userId);
    } catch (error) {
      await forgiveIp();
      throw error;
    }
    if (!user.allowed) {
      if (user.firstRefusal) await this.#failed(ctx, known.userId, 'rate_limited');
      return { kind: 'rate_limited', retryAfterSeconds: user.retryAfterSeconds };
    }
    const uid = known.userId;
    // Only a code actually sent keeps the per-user reservation; every other exit gives both back.
    const refund = () =>
      Promise.allSettled([resendLimiter.forgive(user.ticket), limiter.forgive(ip.ticket)]).then(
        (rs) => {
          if (rs.some((r) => r.status === 'rejected' || !r.value))
            this.deps.onBestEffortFailure?.('AUTH_FORGIVE_FAILED');
        },
      );
    // A returned failure COMMITS (nothing was written); a delivery error throws and rolls back.
    let result;
    try {
      result = await withTenant(
        ctx.tenantId,
        async (
          tx,
        ): Promise<
          | { readonly kind: 'failed'; readonly userId?: string; readonly reason?: FailReason }
          | { readonly kind: 'capped' }
          | { readonly kind: 'sent'; readonly expiresAt: Date; readonly resendCount: number }
        > => {
          const [tenant] = await tx
            .select({ s: tenants.status })
            .from(tenants)
            .where(eq(tenants.id, ctx.tenantId));
          const locked = await lockLoginCredential(tx, uid);
          const row = await readOtpChallenge(tx, ctx.tenantId, body.challengeId, true);
          if (row === undefined || row.userId !== uid || !row.live) return { kind: 'failed' };
          if (tenant?.s !== 'active')
            return { kind: 'failed', userId: uid, reason: 'tenant_suspended' };
          if (locked === undefined) return { kind: 'failed', userId: uid, reason: 'disabled' };
          if (isLocked(locked, locked.now))
            return { kind: 'failed', userId: uid, reason: 'locked' };
          if (row.resendCount >= OTP_MAX_RESENDS) return { kind: 'capped' };
          const code = generateOtpCode();
          const next = row.resendCount + 1;
          const binding = {
            tenantId: ctx.tenantId,
            userId: uid,
            challengeId: row.id,
            sessionDraftId: row.sessionDraftId,
            credentialHash: locked.passwordHash,
            resendCount: next,
          };
          const rotated = await rotateOtpChallenge(tx, {
            tenantId: ctx.tenantId,
            challengeId: row.id,
            expectedResendCount: row.resendCount,
            digest: digestOtpCode(this.#key, binding, code),
          });
          if (rotated === undefined) return { kind: 'failed' };
          await this.#deliver(binding, row.id, code, rotated.expiresAt);
          return { kind: 'sent', ...rotated };
        },
      );
    } catch (error) {
      await refund();
      throw error;
    }
    if (result.kind === 'capped') {
      await refund();
      return { kind: 'resend_limit' };
    }
    if (result.kind === 'failed') {
      await refund();
      if (result.userId) await this.#failed(ctx, result.userId, result.reason ?? 'otp_failed');
      return { kind: 'invalid' };
    }
    await limiter
      .forgive(ip.ticket)
      .catch(() => this.deps.onBestEffortFailure?.('AUTH_FORGIVE_FAILED'));
    return result; // the per-user reservation stays: one code was sent
  }

  async #deliver(
    who: { readonly tenantId: string; readonly userId: string },
    challengeId: string,
    code: string,
    expiresAt: Date,
  ): Promise<void> {
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      // The race bounds the locks even when the channel ignores the abort signal.
      await Promise.race([
        this.deps.channel.deliver(
          { tenantId: who.tenantId, userId: who.userId, challengeId, code, expiresAt },
          abort.signal,
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abort.abort();
            reject(new Error('delivery timeout'));
          }, this.deps.deliveryTimeoutMs ?? OTP_DELIVERY_TIMEOUT_MS);
        }),
      ]);
    } catch {
      // The cause may carry channel details: dropped; the caller's transaction rolls back.
      throw new OtpChannelUnavailableError();
    } finally {
      clearTimeout(timer);
    }
  }

  async verify(
    ctx: LoginContext,
    body: { readonly challengeId: string; readonly code: string },
  ): Promise<OtpVerifyOutcome> {
    const { limiter, audit, auth } = this.deps;
    const refused = (a: { retryAfterSeconds: number }) =>
      ({ kind: 'rate_limited', retryAfterSeconds: a.retryAfterSeconds }) as const;
    // A malformed id is refused before the limiter spends anything.
    if (!z.uuid().safeParse(body.challengeId).success) return { kind: 'invalid' };
    const ip = await limiter.admit(ctx.tenantId, ctx.ip);
    if (!ip.allowed) {
      if (ip.firstRefusal) await this.#failed(ctx, undefined, 'rate_limited');
      return refused(ip);
    }
    const known = await withTenant(ctx.tenantId, (tx) =>
      readOtpChallenge(tx, ctx.tenantId, body.challengeId, false),
    );
    // Dead, expired or consumed: replays must not spend the real user's per-user capacity.
    if (known === undefined || !known.live) return { kind: 'invalid' };
    const user = await limiter.admitUser(ctx.tenantId, known.userId);
    if (!user.allowed) {
      if (user.firstRefusal) await this.#failed(ctx, known.userId, 'rate_limited');
      return refused(user);
    }
    const refresh = generateRefreshToken();
    const deviceLabel = deviceLabelOf(ctx.deviceLabel);
    const result = await withTenant(ctx.tenantId, async (tx): Promise<Committed> => {
      const [tenant] = await tx
        .select({ s: tenants.status })
        .from(tenants)
        .where(eq(tenants.id, ctx.tenantId))
        .for('share'); // S1-16m: waits for a suspension in flight (see LoginService.tenantGate)
      const locked = await lockLoginCredential(tx, known.userId);
      const row = await readOtpChallenge(tx, ctx.tenantId, body.challengeId, true);
      if (row === undefined || row.userId !== known.userId || !row.live) return { kind: 'failed' };
      // Account no longer able to log in: uncounted, nothing issued; same reasons as LoginService.
      const uid = known.userId;
      if (tenant?.s !== 'active')
        return { kind: 'failed', userId: uid, reason: 'tenant_suspended' };
      if (locked === undefined) return { kind: 'failed', userId: uid, reason: 'disabled' };
      if (isLocked(locked, locked.now)) return { kind: 'failed', userId: uid, reason: 'locked' };
      const failed = { kind: 'failed', userId: uid, reason: 'otp_failed' } as const;
      const binding = {
        tenantId: ctx.tenantId,
        userId: row.userId,
        challengeId: row.id,
        sessionDraftId: row.sessionDraftId,
        credentialHash: locked.passwordHash,
        resendCount: row.resendCount,
      };
      if (!otpCodeMatches(this.#key, binding, body.code, row.codeHash)) {
        await recordWrongOtp(tx, ctx.tenantId, row.id); // committed with the transaction
        return failed;
      }
      if (!(await consumeOtpChallenge(tx, ctx.tenantId, row.id))) return { kind: 'failed' };
      // A client that left before the commit gets nothing: the throw rolls the consumption back.
      if (ctx.signal?.aborted) throw new LoginAbortedError();
      await saveLockoutState(tx, row.userId, RESET_LOCKOUT_STATE); // as LoginService on success
      const session = await createSession(
        tx,
        {
          userId: row.userId,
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
        .where(eq(users.id, row.userId));
      await audit.record(tx, {
        action: 'auth.login_succeeded',
        actor: { kind: 'user', id: row.userId },
        objectId: row.userId,
        // identifierKind is not known at this step (the password step typed it): omitted.
        after: { method: 'password_otp', sessionId: session.sessionId },
        context: ctx,
      });
      if (ctx.signal?.aborted) throw new LoginAbortedError();
      return { kind: 'session', session };
    });
    if (result.kind === 'failed') {
      // A dead or foreign challenge (no user) is not audited: a replay flood stays out of the log.
      if (result.userId) await this.#failed(ctx, result.userId, result.reason ?? 'otp_failed');
      return { kind: 'invalid' };
    }
    const { session } = result;
    const accessToken = await signAccessToken(auth, {
      tid: ctx.tenantId,
      sub: session.userId,
      sid: session.sessionId,
    });
    const forgive = (ticket: LoginTicket) =>
      limiter.forgive(ticket).then((ok) => {
        if (!ok) this.deps.onBestEffortFailure?.('AUTH_FORGIVE_FAILED');
      });
    await Promise.allSettled([
      forgive(ip.ticket),
      forgive(user.ticket),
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

  /** Standalone failure audit after the transaction settled. Never holds a code or a challenge id.
   * `userId` only for a failure of a known, otherwise valid challenge's user. */
  async #failed(
    ctx: LoginContext,
    userId: string | undefined,
    reason: FailReason | 'rate_limited',
  ) {
    await this.deps.audit.recordStandalone(ctx.tenantId, {
      action: 'auth.login_failed',
      actor: { kind: 'anonymous' },
      ...(userId && !ANONYMOUS_LOGIN_FAILURES.includes(reason) ? { objectId: userId } : {}),
      after: { method: 'password_otp', reason },
      context: ctx,
    });
  }
}
