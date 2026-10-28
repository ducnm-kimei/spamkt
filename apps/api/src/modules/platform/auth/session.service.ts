// Super Admin refresh and logout (S1-15k; US-ADM-01; CLAUDE.md invariants 1 (exception 3), 7, 8):
// the tenant SessionService (modules/auth/session.service.ts, S1-07g) on the platform tables, in
// tenant-free withPlatform transactions, audited to platform_audit_logs. No route here (S1-15m):
// the refresh token comes from the platform cookie, the principal from a verified platform access
// token (PlatformGuard, S1-15l).
//
// refresh(): one transaction rotates the token (rotatePlatformRefreshToken: session row lock,
// strict reuse detection, idle expiry slid and clamped to the absolute one, a disabled admin
// refused without rotating). Reuse of a used token revokes the session (refresh_reuse) and writes
// platform.auth.session_revoked (by system) in that same transaction, which COMMITS before
// `invalid` is returned; an audit failure there rolls the revocation back and propagates (500).
// The new access token is signed only after the commit. Every refusal is the same `invalid`
// (401 PLATFORM_AUTH_REFRESH_INVALID; the cookie is cleared).
//
// logout(): revokes the CURRENT session of the verified principal (reason self) and writes
// platform.auth.logout and platform.auth.session_revoked (by admin) in one transaction: an audit
// failure leaves the session live. A session already revoked, unknown, or another admin's changes
// nothing and writes nothing. Session ids never come from a request body. The next request with
// a still-unexpired access token fails isPlatformSessionActive.
// Never logged, audited or kept: the refresh tokens (only their SHA-256 digests reach the DB).
import type { ApiPlatformAuthConfig } from '../../../platform/config/platform-auth.js';
import { withPlatform } from '../../../platform/db/index.js';
import { generateRefreshToken, refreshTokenDigest } from '../../auth/token.service.js';
import type { PlatformAuditContext } from '../audit/platform-audit-entry.js';
import type { PlatformAuditWriter } from '../audit/platform-audit-writer.js';
import { signPlatformAccessToken } from './platform-token.service.js';
import {
  lockPlatformSession,
  revokePlatformSession,
  rotatePlatformRefreshToken,
} from './sessions.repository.js';

export type PlatformRefreshOutcome =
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
  /** 401 PLATFORM_AUTH_REFRESH_INVALID, whatever the reason. */
  | { readonly kind: 'invalid' };

export interface PlatformSessionDeps {
  readonly audit: PlatformAuditWriter;
  /** The signing key and access lifetime (one source for sign() and expiresIn), the idle TTL. */
  readonly auth: Pick<
    ApiPlatformAuthConfig,
    'jwtSecret' | 'accessTokenTtlSeconds' | 'refreshIdleTtlSeconds'
  >;
}

/** The verified platform access token's subject: the admin and its session. */
export interface PlatformPrincipal {
  readonly sub: string;
  readonly sid: string;
}

export class PlatformSessionService {
  constructor(private readonly deps: PlatformSessionDeps) {}

  /** Rotates the presented platform refresh token. */
  async refresh(
    ctx: PlatformAuditContext & { readonly ip: string },
    presented: unknown,
  ): Promise<PlatformRefreshOutcome> {
    const digest = refreshTokenDigest(presented);
    if (digest === undefined) return { kind: 'invalid' };
    const { auth, audit } = this.deps;
    const next = generateRefreshToken();
    const outcome = await withPlatform(async (tx) => {
      const rotated = await rotatePlatformRefreshToken(tx, digest, next.digest, {
        idleSeconds: auth.refreshIdleTtlSeconds,
        ip: ctx.ip,
      });
      if (rotated.kind === 'reused') {
        await audit.record(tx, {
          action: 'platform.auth.session_revoked',
          adminId: rotated.adminId,
          after: { sessionId: rotated.sessionId, reason: 'refresh_reuse', by: 'system' },
          context: ctx,
        });
      }
      return rotated;
    });
    if (outcome.kind !== 'rotated') return { kind: 'invalid' };
    const accessToken = await signPlatformAccessToken(auth, {
      sub: outcome.adminId,
      sid: outcome.sessionId,
    });
    return {
      kind: 'success',
      accessToken,
      expiresIn: auth.accessTokenTtlSeconds,
      refreshToken: next.token,
      refreshExpiresAt: outcome.idleExpiresAt,
      sessionId: outcome.sessionId,
      adminId: outcome.adminId,
    };
  }

  /** Revokes the principal's current session; true if this call revoked it. */
  async logout(ctx: PlatformAuditContext, principal: PlatformPrincipal): Promise<boolean> {
    const { audit } = this.deps;
    return withPlatform(async (tx) => {
      const session = await lockPlatformSession(tx, principal.sid);
      if (session === undefined || session.adminId !== principal.sub) return false;
      if (!(await revokePlatformSession(tx, principal.sid, 'self'))) return false;
      const adminId = principal.sub;
      await audit.record(tx, {
        action: 'platform.auth.logout',
        adminId,
        after: { sessionId: principal.sid },
        context: ctx,
      });
      await audit.record(tx, {
        action: 'platform.auth.session_revoked',
        adminId,
        after: { sessionId: principal.sid, reason: 'self', by: 'admin' },
        context: ctx,
      });
      return true;
    });
  }
}
