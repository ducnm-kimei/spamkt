// Self-service password change (S1-09d; US-TEN-01, CLAUDE.md invariants 1, 7, 8, issue #194).
// Same shape as login: (1) read the credential without locks; (2) OUTSIDE any transaction verify
// the current password and hash the new one (argon2 takes tens of ms; ARGON2_SLOTS bounds it);
// (3) ONE withTenant transaction locks users -> user_credentials (lockLoginCredential: ACTIVE users
// only) -> the current session -> the other sessions (erd.md §4 lock order), compares the LOCKED
// hash with the one verified (changed meanwhile: 409, nothing written), writes the hash, resets the
// failed-login state, audits user.password_changed (a marker only) and revokes every other session
// (reason password_changed: per-session audit + one user.sessions_revoked event, all atomic). The
// current session stays valid. A wrong current password counts as a failed login attempt (same
// lockout arithmetic; a locked account is refused without counting). Reusing the current password
// is refused (400 PASSWORD_UNCHANGED); a wrong current password is 400 CURRENT_PASSWORD_INVALID. No password, hash or token reaches an error, log or audit.
import { API_ERROR_CODES, AUTH_ERROR_CODES, passwordPolicyIssues } from '@spamkt/shared';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { withTenant } from '../../platform/db/index.js';
import { AUDIT_CHANGED, type AuditContext } from '../audit/audit-entry.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import {
  clearExpiredLock,
  findPasswordCredential,
  isLocked,
  lockLoginCredential,
  nextFailureState,
  saveLockoutState,
  savePasswordHash,
} from './credentials.repository.js';
import { ARGON2_SLOTS, LoginAbortedError, LoginBusyError } from './login.service.js';
import { retireUserOtpChallenges } from './otp.repository.js';
import type { PasswordService } from './password.service.js';
import { revokeSessionsWithEffects } from './session-revocation.js';
import { lockUserSession } from './sessions.repository.js';

export interface PasswordChangeRequest {
  readonly tenantId: string;
  readonly userId: string;
  /** The session of the request (access token `sid`): the one that stays valid. */
  readonly sessionId: string;
  readonly currentPassword: string;
  readonly newPassword: string;
  readonly context?: AuditContext;
  /** Aborts the wait for an argon2 slot (client gone). */
  readonly signal?: AbortSignal;
}

/** Retry-After (s) when the argon2 queue is full or the client left: as the login's. */
const BUSY_RETRY_AFTER_S = 1;

export interface PasswordChangeResult {
  /** Sessions revoked by this change (the current one is never among them), sorted. */
  readonly revokedSessionIds: readonly string[];
}

export interface PasswordChangeDeps {
  readonly passwords: PasswordService;
  readonly audit: AuditWriter;
  readonly lockout: ApiAuthConfig['lockout'];
}

const unauthenticated = () => new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
const wrongPassword = () => new AppException(400, AUTH_ERROR_CODES.CURRENT_PASSWORD_INVALID);
const concurrent = () => new AppException(409, AUTH_ERROR_CODES.PASSWORD_CHANGED_CONCURRENTLY);

export class PasswordChangeService {
  constructor(private readonly deps: PasswordChangeDeps) {}

  async change(req: PasswordChangeRequest): Promise<PasswordChangeResult> {
    const { passwords, audit, lockout } = this.deps;
    const read = await withTenant(req.tenantId, (tx) => findPasswordCredential(tx, req.userId));
    if (read === undefined) throw unauthenticated(); // not active / no credential
    const issues = passwordPolicyIssues(req.newPassword, read);
    if (issues.length > 0)
      throw new AppException(400, AUTH_ERROR_CODES.PASSWORD_POLICY, issues.join(','));

    const lockedAtRead = isLocked(read, read.now);
    const release = await ARGON2_SLOTS.acquire(req.signal).catch((error: unknown) => {
      if (error instanceof LoginBusyError || error instanceof LoginAbortedError) {
        throw new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, {
          retryAfter: BUSY_RETRY_AFTER_S,
          quiet: true,
        });
      }
      throw error;
    });
    let verified: boolean;
    let newHash: string | undefined;
    try {
      verified = await passwords.verify(
        lockedAtRead ? undefined : read.passwordHash,
        req.currentPassword,
      );
      if (verified && req.newPassword !== req.currentPassword) {
        newHash = await passwords.hash(req.newPassword);
      }
    } finally {
      release();
    }
    if (verified && newHash === undefined)
      throw new AppException(400, AUTH_ERROR_CODES.PASSWORD_UNCHANGED);

    const outcome = await withTenant(req.tenantId, async (tx) => {
      const locked = await lockLoginCredential(tx, req.userId);
      if (locked === undefined) return 'unauthenticated' as const; // disabled meanwhile
      const session = await lockUserSession(tx, req.userId, req.sessionId);
      if (session === undefined || !session.live) return 'unauthenticated' as const;
      if (locked.passwordHash !== read.passwordHash) return 'changed' as const;
      if (!verified || newHash === undefined) {
        const { state } = clearExpiredLock(locked, locked.now);
        const counts = !lockedAtRead && !isLocked(state, locked.now);
        await saveLockoutState(
          tx,
          req.userId,
          counts ? nextFailureState(state, locked.now, lockout).state : state,
        );
        return 'wrong' as const;
      }
      // No row updated (cannot happen under the lock): abort, so nothing below commits.
      if (!(await savePasswordHash(tx, req.userId, newHash))) throw concurrent();
      await retireUserOtpChallenges(tx, req.tenantId, req.userId); // stale password step dies
      const actor = { kind: 'user', id: req.userId } as const;
      const context = req.context === undefined ? {} : { context: req.context };
      await audit.record(tx, {
        action: 'user.password_changed',
        actor,
        objectId: req.userId,
        after: { password: AUDIT_CHANGED },
        ...context,
      });
      const { revokedIds } = await revokeSessionsWithEffects(tx, audit, {
        mode: 'all-except-current',
        currentSessionId: req.sessionId,
        userId: req.userId,
        reason: 'password_changed',
        actor: { kind: 'system' },
        ...context,
      });
      return revokedIds;
    });
    if (outcome === 'unauthenticated') throw unauthenticated();
    if (outcome === 'changed') throw concurrent();
    if (outcome === 'wrong') throw wrongPassword();
    return { revokedSessionIds: outcome };
  }
}
