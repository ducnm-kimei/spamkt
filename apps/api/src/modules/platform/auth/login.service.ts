// Super Admin login (S1-15j; US-ADM-01, Q-16 (a); CLAUDE.md invariants 1 (exception 3), 7, 8): one
// request carries email, password AND TOTP code; a password alone never opens a session. No route
// here (S1-15m): login() returns a closed outcome mapped to 200 / 401
// PLATFORM_AUTH_INVALID_CREDENTIALS / 429 + Retry-After, the same 401 whatever failed.
//
// The order of the tenant login (modules/auth/login.service.ts, S1-07f): (1) the platform IP limit
// first (its own Redis namespace and HMAC key; only a window's first refusal is audited); (2) an
// argon2 slot; (3) a read without locks (the active admin of the normalised email, and who holds
// the email for the audit reason; a malformed email reads a sentinel); (4) exactly ONE argon2
// verification, the dummy hash for an unknown, disabled or locked admin or a malformed email; then,
// only after a right password, the TOTP code against the decrypted secret: the lowest matching step
// after the last consumed one, or a replay when only consumed steps match; (5) one committing
// withPlatform transaction: lock the admin row, re-check the hash and envelope verified, clear an
// expired lock (audited), refuse a locked admin without counting, count a wrong password, a wrong
// or replayed code (invalid TOTP attempts lock the account too), then consume the step atomically
// (consumeTotpStep: of concurrent logins with one code, exactly one wins, the others count as
// replays). A success resets the counters, stamps last_login_at, creates the session with its first
// refresh token and audits platform.auth.login_succeeded, all or nothing. A failure COMMITS its
// counters first, then platform.auth.login_failed is written standalone, then `invalid` returns.
// (6) After a success commits: sign the access token, forgive the IP reservation (best effort).
// Never logged, audited or kept: the email, the password, the code, the secret, the tokens.
import { normalizeEmail } from '@spamkt/shared';
import { eq } from 'drizzle-orm';
import { platformAdmins } from '../../../db/schema/index.js';
import type { ApiAuthConfig } from '../../../platform/config/auth.js';
import type { ApiPlatformAuthConfig } from '../../../platform/config/platform-auth.js';
import { CryptoError } from '../../../platform/crypto/envelope.js';
import { type Tx, withPlatform } from '../../../platform/db/index.js';
import {
  clearExpiredLock,
  isLocked,
  nextFailureState,
  RESET_LOCKOUT_STATE,
} from '../../auth/credentials.repository.js';
import type { LoginLimiter } from '../../auth/login-limiter.js';
import {
  ARGON2_CONCURRENCY,
  ARGON2_QUEUE_MAX,
  type BestEffortFailure,
  deviceLabelOf,
  Semaphore,
} from '../../auth/login.service.js';
import type { PasswordService } from '../../auth/password.service.js';
import { generateRefreshToken } from '../../auth/token.service.js';
import type { PlatformAuditContext, PlatformAuditEntryOf } from '../audit/platform-audit-entry.js';
import { ANONYMOUS_PLATFORM_LOGIN_FAILURES } from '../audit/platform-audit-entry.js';
import type { PlatformAuditWriter } from '../audit/platform-audit-writer.js';
import {
  consumeTotpStep,
  findLoginAdmin,
  type LoginAdmin,
  lockLoginAdmin,
  markAdminLoggedIn,
  saveAdminLockoutState,
} from './admins.repository.js';
import type { PlatformTokenService } from './platform-token.service.js';
import { createPlatformSession, type PlatformSessionTimes } from './sessions.repository.js';
import type { TotpService } from './totp.service.js';

/** The one scope of the platform limiter (namespace `platform`): never a tenant id (those are v7). */
export const PLATFORM_LIMIT_SCOPE = '00000000-0000-4000-8000-000000000000';
const SENTINEL_ID = '00000000-0000-0000-0000-000000000000';
// Never a stored email (the email CHECK forbids whitespace): matches no row.
const SENTINEL_EMAIL = 'no such admin';

export interface PlatformLoginContext extends PlatformAuditContext {
  /** Trusted client IP (S1-02). */
  readonly ip: string;
  /** From the User-Agent; trimmed and cut to 80 characters, empty is none. */
  readonly deviceLabel?: string;
  /** The request's abort signal: a login still waiting for argon2 is dropped when it fires. */
  readonly signal?: AbortSignal;
}

export type PlatformLoginOutcome =
  | {
      readonly kind: 'success';
      readonly accessToken: string;
      readonly expiresIn: number;
      /** For the platform cookie only (never logged, stored or audited). */
      readonly refreshToken: string;
      readonly refreshExpiresAt: Date;
      readonly sessionId: string;
      readonly adminId: string;
    }
  /** 401 PLATFORM_AUTH_INVALID_CREDENTIALS, whatever the reason. */
  | { readonly kind: 'invalid' }
  /** 429 PLATFORM_AUTH_TOO_MANY_ATTEMPTS with Retry-After. */
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number };

type Reason = PlatformAuditEntryOf<'platform.auth.login_failed'>['after']['reason'];
type Failure = { readonly reason: Reason; readonly adminId?: string };
/** The TOTP outcome judged outside the transaction: a step to consume, or why there is none. */
type TotpCheck = { readonly step: number } | { readonly reason: 'totp_failed' | 'totp_replayed' };

export interface PlatformLoginDeps {
  readonly passwords: PasswordService;
  readonly totp: TotpService;
  /** A LoginLimiter in namespace `platform`, keyed by the platform signing secret. */
  readonly limiter: LoginLimiter;
  readonly audit: PlatformAuditWriter;
  readonly tokens: PlatformTokenService;
  readonly sessions: Pick<
    ApiPlatformAuthConfig,
    'accessTokenTtlSeconds' | 'refreshIdleTtlSeconds' | 'refreshAbsoluteTtlSeconds'
  >;
  /** The AUTH_LOCKOUT_* thresholds of the tenant login. */
  readonly lockout: ApiAuthConfig['lockout'];
  /** argon2 slots; share the tenant login's to bound the process (default: a new semaphore). */
  readonly slots?: Semaphore;
  readonly now?: () => number;
  readonly onBestEffortFailure?: (code: BestEffortFailure) => void;
}

/** Only the audit metadata of the request (never the device label or the signal). */
const contextOf = (ctx: PlatformLoginContext): PlatformAuditContext => ({
  ip: ctx.ip,
  ...(ctx.requestId === undefined ? {} : { requestId: ctx.requestId }),
});

/** Who holds an email, any status (for the audit reason only; never a secret column). */
async function holderOf(tx: Tx, email: string) {
  const [row] = await tx
    .select({ id: platformAdmins.id, status: platformAdmins.status })
    .from(platformAdmins)
    .where(eq(platformAdmins.email, email));
  return row;
}

export class PlatformLoginService {
  readonly #slots: Semaphore;
  readonly #now: () => number;
  constructor(private readonly deps: PlatformLoginDeps) {
    this.#slots = deps.slots ?? new Semaphore(ARGON2_CONCURRENCY, ARGON2_QUEUE_MAX);
    this.#now = deps.now ?? Date.now;
  }

  /** One Super Admin login attempt (see the header for the order). */
  async login(
    ctx: PlatformLoginContext,
    body: { readonly email: string; readonly password: string; readonly totpCode: string },
  ): Promise<PlatformLoginOutcome> {
    const { limiter, passwords, audit, tokens, sessions, lockout } = this.deps;
    const admission = await limiter.admit(PLATFORM_LIMIT_SCOPE, ctx.ip);
    if (!admission.allowed) {
      if (admission.firstRefusal) await this.#audit(ctx, { reason: 'rate_limited' });
      return { kind: 'rate_limited', retryAfterSeconds: admission.retryAfterSeconds };
    }
    let release: () => void;
    try {
      release = await this.#slots.acquire(ctx.signal);
    } catch (error) {
      await limiter.forgive(admission.ticket); // not an attempt: nothing was checked
      throw error;
    }
    const email = normalizeEmail(body.email);
    let read: { admin?: LoginAdmin; holder?: { id: string; status: string } };
    let passwordOk: boolean;
    try {
      read = await withPlatform(async (tx) => ({
        admin: await findLoginAdmin(tx, email ?? SENTINEL_EMAIL),
        holder: await holderOf(tx, email ?? SENTINEL_EMAIL),
      }));
      const { admin } = read;
      const usable = admin !== undefined && !isLocked(admin, admin.now) ? admin : undefined;
      passwordOk = await passwords.verify(usable?.passwordHash, body.password);
    } finally {
      release();
    }
    const admin = email === undefined ? undefined : read.admin;
    const lockedAtRead = admin !== undefined && isLocked(admin, admin.now);
    // Only a right password reaches the TOTP check: the code is judged for nothing else.
    const totp = passwordOk && admin ? await this.#checkTotp(admin, body.totpCode) : undefined;
    const refresh = generateRefreshToken();
    const deviceLabel = deviceLabelOf(ctx.deviceLabel);
    const context = contextOf(ctx);
    type Committed = { failure: Failure } | { session: PlatformSessionTimes };
    const result = await withPlatform(async (tx): Promise<Committed> => {
      const locked = await lockLoginAdmin(tx, admin?.adminId ?? SENTINEL_ID);
      if (admin === undefined || locked === undefined) {
        await saveAdminLockoutState(tx, SENTINEL_ID, RESET_LOCKOUT_STATE); // same shape, no row
        return { failure: this.#withoutAdmin(read, email, admin?.adminId) };
      }
      const { state, cleared } = clearExpiredLock(locked, locked.now);
      if (cleared) {
        await audit.record(tx, {
          action: 'platform.auth.lockout_cleared',
          adminId: locked.adminId,
          after: { lockoutLevel: state.lockoutLevel },
          context,
        });
      }
      const adminId = locked.adminId;
      if (lockedAtRead || isLocked(state, locked.now)) {
        await saveAdminLockoutState(tx, adminId, state);
        return { failure: { reason: 'locked', adminId } };
      }
      // The hash and envelope verified are still the stored ones (no CLI reset meanwhile).
      const same =
        locked.passwordHash === admin.passwordHash &&
        locked.totpSecretEnc.equals(admin.totpSecretEnc);
      let reason: Reason | undefined;
      if (!passwordOk || !same || totp === undefined) reason = 'invalid_credentials';
      else if ('reason' in totp) reason = totp.reason;
      else if (!(await consumeTotpStep(tx, adminId, totp.step))) reason = 'totp_replayed';
      if (reason !== undefined) {
        await saveAdminLockoutState(
          tx,
          adminId,
          nextFailureState(state, locked.now, lockout).state,
        );
        return { failure: { reason, adminId } };
      }
      await markAdminLoggedIn(tx, adminId);
      const session = await createPlatformSession(
        tx,
        {
          adminId,
          refreshTokenDigest: refresh.digest,
          ...(deviceLabel ? { deviceLabel } : {}),
          ip: ctx.ip,
        },
        {
          idleSeconds: sessions.refreshIdleTtlSeconds,
          absoluteSeconds: sessions.refreshAbsoluteTtlSeconds,
        },
      );
      // Unreachable while the active row is locked; a throw rolls the consumed step back.
      if (session === undefined) throw new Error('platform session not created');
      await audit.record(tx, {
        action: 'platform.auth.login_succeeded',
        adminId,
        after: { method: 'password_totp', sessionId: session.sessionId },
        context,
      });
      return { session };
    });
    if ('failure' in result) {
      await this.#audit(ctx, result.failure);
      return { kind: 'invalid' };
    }
    const { session } = result;
    const accessToken = await tokens.sign({ sub: session.adminId, sid: session.sessionId });
    if (!(await limiter.forgive(admission.ticket))) {
      this.deps.onBestEffortFailure?.('AUTH_FORGIVE_FAILED');
    }
    return {
      kind: 'success',
      accessToken,
      expiresIn: sessions.accessTokenTtlSeconds,
      refreshToken: refresh.token,
      refreshExpiresAt: session.idleExpiresAt,
      sessionId: session.sessionId,
      adminId: session.adminId,
    };
  }

  /** The step to consume, or why there is none. A tampered or misbound envelope fails the code;
   * an unknown key version (configuration) propagates. The secret is zeroed after use. */
  async #checkTotp(admin: LoginAdmin, code: string): Promise<TotpCheck> {
    let secret: Buffer;
    try {
      secret = await this.deps.totp.decryptSecret(admin.adminId, admin.totpSecretEnc);
    } catch (error) {
      if (error instanceof CryptoError) return { reason: 'totp_failed' };
      throw error;
    }
    try {
      const now = this.#now();
      const step = this.deps.totp.verify(secret, code, admin.lastTotpStep, now);
      if (step !== undefined) return { step };
      const any = this.deps.totp.verify(secret, code, null, now);
      return { reason: any === undefined ? 'totp_failed' : 'totp_replayed' };
    } finally {
      secret.fill(0);
    }
  }

  /** The reason of a failure without a lockable active admin. */
  #withoutAdmin(
    read: { holder?: { id: string; status: string } },
    email: string | undefined,
    lostAdminId: string | undefined,
  ): Failure {
    if (email === undefined) return { reason: 'malformed_email' };
    if (lostAdminId) return { reason: 'disabled', adminId: lostAdminId }; // disabled meanwhile
    const holder = read.holder;
    if (holder === undefined) return { reason: 'unknown_admin' };
    if (holder.status === 'disabled') return { reason: 'disabled', adminId: holder.id };
    return { reason: 'invalid_credentials', adminId: holder.id }; // created meanwhile
  }

  /** The standalone failure audit, after the failed transaction has committed. */
  async #audit(ctx: PlatformLoginContext, f: Failure): Promise<void> {
    const anonymous = (ANONYMOUS_PLATFORM_LOGIN_FAILURES as readonly string[]).includes(f.reason);
    await this.deps.audit.recordStandalone({
      action: 'platform.auth.login_failed',
      ...(f.adminId && !anonymous ? { adminId: f.adminId } : {}),
      after: { reason: f.reason },
      context: contextOf(ctx),
    });
  }
}
