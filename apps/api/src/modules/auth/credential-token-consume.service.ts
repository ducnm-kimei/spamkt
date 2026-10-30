// Public consumption of a credential link (S1-10d; US-TEN-01, US-TEN-06; CLAUDE.md invariants 1, 3,
// 7, 8). The token is the only proof: the tenant comes from the caller (resolved Host), the user and
// purpose from the stored token, never from the request. Flow, as login / password change:
//  (1) admit through the limiter (tenant + trusted IP) BEFORE any lookup or argon2; a refusal or a
//      Redis failure is final (fail closed); a failure keeps its reservation, success forgives it;
//  (2) the GENERIC password policy (length, well-formedness: independent of any user) runs first,
//      for every token live or not: a weak password is 400 PASSWORD_POLICY with no argon2 and no
//      token lookup, and gives back its reservation (pure validation, not a guess). Then a
//      lock-free pre-read of the live token -> user + purpose, and the password is hashed OUTSIDE
//      any transaction under the shared ARGON2_SLOTS;
//  (3) ONE transaction, lock order lockRbacRevision -> users -> token row -> user_credentials ->
//      sessions -> refresh tokens (issuance locks the revision first, so no deadlock): the token is
//      consumed by a guarded UPDATE, status is judged again under the lock (activation: invited,
//      reset: active, disabled never), only the identifier-dependent policy (password equals the user's email/phone) against the locked
//      identifiers (a rejection rolls the consume back and keeps its reservation), then the
//      credential is written, lockout cleared, user.password_set audited (anonymous actor, object =
//      the token's user) and every session and refresh token revoked with its event. Activation
//      runs through PermissionChanges (kind user_password_set: cache invalidated after COMMIT);
//      invited -> active leaves used_users unchanged (invited users already count, #260).
// Unknown, consumed, expired, superseded, cross-tenant and wrong-state links are all one
// CREDENTIAL_TOKEN_INVALID after the same argon2 work. Nothing secret is logged or audited.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  CREDENTIAL_TOKEN_ERROR_CODES,
  type CredentialTokenPurpose,
  credentialTokenSchema,
  passwordPolicyIssues,
} from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { AUDIT_CHANGED, type AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PermissionChanges, type PermissionChangeAudit } from '../rbac/permission-change.js';
import { lockRbacRevision } from '../rbac/revision-lock.js';
import {
  consumeCredentialToken,
  credentialTokenDigest,
  findLiveCredentialToken,
  markUserActivated,
  readTokenUser,
} from './credential-token.repository.js';
import {
  insertCredential,
  lockCredentialForUnlock,
  savePasswordHash,
} from './credentials.repository.js';
import type { LoginLimiter, LoginTicket } from './login-limiter.js';
import { LoginLimiterError } from './login-limiter.js';
import { ARGON2_SLOTS, LoginAbortedError, LoginBusyError } from './login.service.js';
import { retireUserOtpChallenges } from './otp.repository.js';
import { PasswordService } from './password.service.js';
import { revokeSessionsWithEffects } from './session-revocation.js';

/** DI token of the limiter of the public consume route (namespace `credential`). */
export const CREDENTIAL_TOKEN_LIMITER = Symbol('CREDENTIAL_TOKEN_LIMITER');
const BUSY_RETRY_AFTER_S = 1;
const LIMITER_RETRY_AFTER_S = 5;

/** The window for (tenant, address) is full: the controller answers 429 + Retry-After and audits
 * the window's first refusal only. */
export class CredentialTokenRateLimitedError extends Error {
  override readonly name = 'CredentialTokenRateLimitedError';
  constructor(
    readonly retryAfterSeconds: number,
    readonly firstRefusal: boolean,
  ) {
    super('too many credential-link attempts');
  }
}

export interface CredentialTokenConsumeRequest {
  readonly tenantId: string;
  /** Trusted request IP (req.ip under TRUST_PROXY). */
  readonly ip: string;
  readonly token: string;
  readonly newPassword: string;
  readonly context?: AuditContext;
  readonly signal?: AbortSignal;
}

const invalid = () => new AppException(400, CREDENTIAL_TOKEN_ERROR_CODES.CREDENTIAL_TOKEN_INVALID);
const unavailable = (retryAfter: number) =>
  new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, {
    retryAfter,
    quiet: true,
  });

@Injectable()
export class CredentialTokenConsumeService {
  constructor(
    @Inject(CREDENTIAL_TOKEN_LIMITER)
    private readonly limiter: Pick<LoginLimiter, 'admit' | 'forgive'>,
    @Inject(PasswordService) private readonly passwords: PasswordService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(PermissionChanges) private readonly changes: PermissionChanges,
  ) {}

  async consume(req: CredentialTokenConsumeRequest): Promise<void> {
    const ticket = await this.admit(req);
    const generic = passwordPolicyIssues(req.newPassword);
    if (generic.length > 0) {
      await this.limiter.forgive(ticket); // validation only, nothing guessed
      throw new AppException(400, AUTH_ERROR_CODES.PASSWORD_POLICY, generic.join(','));
    }
    const digest = credentialTokenSchema.safeParse(req.token).success
      ? credentialTokenDigest(req.token)
      : undefined;
    const found =
      digest &&
      (await withTenant(req.tenantId, (tx) => findLiveCredentialToken(tx, req.tenantId, digest)));
    const user = found
      ? await withTenant(req.tenantId, (tx) => readTokenUser(tx, req.tenantId, found.userId, false))
      : undefined;
    // Same argon2 work for every outcome (an unusable link hashes too).
    const hash = await this.hashBounded(req.newPassword, req.signal);
    if (!digest || !found || !user) throw invalid();

    const entry = (
      purpose: CredentialTokenPurpose,
    ): PermissionChangeAudit<'user_password_set'> => ({
      action: 'user.password_set',
      actor: { kind: 'anonymous' },
      objectId: found.userId,
      after: { password: AUDIT_CHANGED, purpose },
      ...(req.context === undefined ? {} : { context: req.context }),
    });
    const body = async (tx: Tx) => {
      await this.consumeLocked(tx, req, digest, found, hash);
      return entry(found.purpose);
    };
    if (found.purpose === 'activation') {
      await this.changes.apply(req.tenantId, {
        kind: 'user_password_set',
        targets: { userIds: [found.userId] },
        mutate: async (tx) => {
          const audit = await body(tx);
          return { result: undefined, audit: [audit] };
        },
      });
    } else {
      await withTenant(req.tenantId, async (tx) => {
        await lockRbacRevision(tx);
        await this.audit.record(tx, await body(tx));
      });
    }
    await this.limiter.forgive(ticket); // best effort, after COMMIT
  }

  /** Everything after the revision lock; any throw rolls the whole transaction back. */
  private async consumeLocked(
    tx: Tx,
    req: CredentialTokenConsumeRequest,
    digest: Buffer,
    found: { readonly userId: string; readonly purpose: CredentialTokenPurpose },
    hash: string,
  ): Promise<void> {
    const user = await readTokenUser(tx, req.tenantId, found.userId, true);
    const expected = found.purpose === 'activation' ? 'invited' : 'active';
    if (user?.status !== expected) throw invalid(); // disabled never, whatever the purpose
    const used = await consumeCredentialToken(tx, req.tenantId, digest);
    if (used?.userId !== found.userId || used.purpose !== found.purpose) throw invalid();
    const issues = passwordPolicyIssues(req.newPassword, user);
    if (issues.length > 0)
      throw new AppException(400, AUTH_ERROR_CODES.PASSWORD_POLICY, issues.join(','));
    if (found.purpose === 'activation') {
      const ok =
        (await insertCredential(tx, req.tenantId, found.userId, hash)) &&
        (await markUserActivated(tx, found.userId));
      if (!ok) throw invalid();
    } else {
      const locked = await lockCredentialForUnlock(tx, found.userId);
      if (locked === undefined || !(await savePasswordHash(tx, found.userId, hash)))
        throw invalid();
    }
    await retireUserOtpChallenges(tx, req.tenantId, found.userId); // stale password step dies
    await revokeSessionsWithEffects(tx, this.audit, {
      mode: 'all',
      userId: found.userId,
      reason: 'password_changed',
      actor: { kind: 'system' },
      ...(req.context === undefined ? {} : { context: req.context }),
    });
  }

  private async admit(req: CredentialTokenConsumeRequest): Promise<LoginTicket> {
    let admission;
    try {
      admission = await this.limiter.admit(req.tenantId, req.ip);
    } catch (error) {
      if (error instanceof LoginLimiterError) throw unavailable(LIMITER_RETRY_AFTER_S);
      throw error;
    }
    if (!admission.allowed) {
      throw new CredentialTokenRateLimitedError(
        admission.retryAfterSeconds,
        admission.firstRefusal,
      );
    }
    return admission.ticket;
  }

  private async hashBounded(password: string, signal?: AbortSignal): Promise<string> {
    const release = await ARGON2_SLOTS.acquire(signal).catch((error: unknown) => {
      if (error instanceof LoginBusyError || error instanceof LoginAbortedError) {
        throw unavailable(BUSY_RETRY_AFTER_S);
      }
      throw error;
    });
    try {
      return await this.passwords.hash(password);
    } finally {
      release();
    }
  }
}
