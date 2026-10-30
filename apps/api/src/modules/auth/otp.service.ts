// Login OTP verification (S1-11c; US-TEN-04; CLAUDE.md invariants 1, 7, 8). No route yet (S1-11e).
// verify() completes a login whose password step already issued a challenge: only a correct code
// creates the session, so no session, token or success audit exists before it.
//
// Order: (1) limiter admission per client IP, then (2) a lock-free read of the challenge to learn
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
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { tenants, users } from '../../db/schema/index.js';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { withTenant } from '../../platform/db/index.js';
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
  type LoginContext,
  requestTokenCleanup,
} from './login.service.js';
import { otpCodeMatches, otpDigestKey } from './otp-crypto.js';
import { consumeOtpChallenge, readOtpChallenge, recordWrongOtp } from './otp.repository.js';
import { createSession, type SessionTimes } from './sessions.repository.js';
import { generateRefreshToken, signAccessToken } from './token.service.js';

export type OtpVerifyOutcome =
  | ({ readonly kind: 'success' } & IssuedTokens)
  /** 401 OTP_INVALID, whatever the reason. */
  | { readonly kind: 'invalid' }
  /** 429 AUTH_TOO_MANY_ATTEMPTS with Retry-After. LoginLimiterError is 503. */
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number };

export interface OtpDeps {
  /** Admits per IP and per user (namespace `otp`); both reservations are forgiven on success. */
  readonly limiter: Pick<LoginLimiter, 'admit' | 'admitUser' | 'forgive'>;
  readonly audit: AuditWriter;
  readonly auth: ApiAuthConfig;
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
        .where(eq(tenants.id, ctx.tenantId));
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
