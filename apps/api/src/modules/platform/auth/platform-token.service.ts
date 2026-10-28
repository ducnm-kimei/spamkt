// Super Admin access tokens (S1-15i; US-ADM-01; CLAUDE.md invariants 1 (exception 3) and 7). A
// closed token type of modules/auth/token.service.ts: HS256 JWT signed with the platform's own
// file-only secret (PLATFORM_JWT_SECRET_FILE, S1-15f, never the tenant one); claims exactly
// aud = "platform", sub (Super Admin id), sid (platform session), iat, exp = iat + 15 minutes.
// No tid, so no tenant authority: a token naming a tenant is refused (closed claim set). A tenant
// token fails here three ways over (audience, claim set, key) and a platform token fails the tenant
// verification the same ways. The caller (PlatformGuard, S1-15l) still checks the session on every
// request (isPlatformSessionActive). Refresh tokens reuse the tenant primitives as they are
// (generateRefreshToken / refreshTokenDigest: 32 random bytes, digest-only storage).
import { Injectable } from '@nestjs/common';
import type { ApiPlatformAuthConfig } from '../../../platform/config/platform-auth.js';
import { type ApiConfig, InjectApiConfig } from '../../../platform/config/config.module.js';
import {
  type ClosedTokenType,
  signClosedToken,
  verifyClosedToken,
} from '../../auth/token.service.js';
import { PlatformKeyConfigError } from './platform-key-provider.js';

export const PLATFORM_ACCESS_TOKEN_AUDIENCE = 'platform';
const PLATFORM_CLAIMS = ['sid'] as const;

/** Who a platform access token speaks for: lower-case UUIDs from the server's own records. */
export interface PlatformAccessTokenSubject {
  /** The Super Admin. */
  readonly sub: string;
  /** Its platform session. */
  readonly sid: string;
}
export interface PlatformAccessTokenClaims extends PlatformAccessTokenSubject {
  readonly iat: number;
  readonly exp: number;
}

type PlatformAuth = Pick<ApiPlatformAuthConfig, 'jwtSecret' | 'accessTokenTtlSeconds'>;
const platformType = (auth: PlatformAuth): ClosedTokenType<'sid'> => ({
  audience: PLATFORM_ACCESS_TOKEN_AUDIENCE,
  claims: PLATFORM_CLAIMS,
  secret: auth.jwtSecret,
  ttlSeconds: auth.accessTokenTtlSeconds,
});

/** Signs a platform access token for `subject`, issued at `nowMs` (default now). */
export function signPlatformAccessToken(
  auth: PlatformAuth,
  subject: PlatformAccessTokenSubject,
  nowMs: number = Date.now(),
): Promise<string> {
  return signClosedToken(platformType(auth), subject, nowMs);
}

/** The claims of a valid platform access token at `nowMs`; throws AccessTokenError otherwise
 * (`expired` lets the client refresh; never quoted in a response). */
export async function verifyPlatformAccessToken(
  auth: PlatformAuth,
  token: unknown,
  nowMs: number = Date.now(),
): Promise<PlatformAccessTokenClaims> {
  const { sub, sid, iat, exp } = await verifyClosedToken(platformType(auth), token, nowMs);
  return { sub, sid, iat, exp };
}

/** The functions above bound to the platform auth settings (APP_ROLE=api with PLATFORM_*). */
@Injectable()
export class PlatformTokenService {
  readonly #auth: PlatformAuth;

  constructor(@InjectApiConfig() config: ApiConfig) {
    if (config.platformAuth === undefined) throw new PlatformKeyConfigError();
    // Only what tokens need: the signing secret and the lifetime, never the TOTP keys.
    const { jwtSecret, accessTokenTtlSeconds } = config.platformAuth;
    this.#auth = { jwtSecret, accessTokenTtlSeconds };
  }

  /** The lifetime sign() gives every token: the only source of a response's expiresIn. */
  get accessTokenTtlSeconds(): number {
    return this.#auth.accessTokenTtlSeconds;
  }

  sign(subject: PlatformAccessTokenSubject, nowMs?: number): Promise<string> {
    return signPlatformAccessToken(this.#auth, subject, nowMs);
  }

  verify(token: unknown, nowMs?: number): Promise<PlatformAccessTokenClaims> {
    return verifyPlatformAccessToken(this.#auth, token, nowMs);
  }
}
