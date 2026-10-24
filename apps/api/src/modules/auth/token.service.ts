// Tenant access and refresh tokens (S1-07b; US-TEN-01..03, architecture.md §8 decision 9, CLAUDE.md
// invariant 7). No database, no routes: S1-07d..i persist and expose them.
//
// Access token: a JWT signed HS256 with the file-only secret of platform/config/auth.ts (a
// KeyObject). Header {alg: HS256, typ: JWT}; claims exactly aud = "tenant", tid (tenant), sub
// (user), sid (session), iat, exp = iat + 15 minutes. Verification is closed: only HS256 (never
// `none` or an asymmetric alg), aud exactly "tenant", every claim present and of its shape, no other
// claim, exp - iat = 15 minutes, iat not in the future, exp not passed (both within
// CLOCK_TOLERANCE_SECONDS, for clock skew between API instances). The caller (AuthGuard,
// S1-07h) still compares tid with the tenant of the Host and checks the session state.
// Library: `jose` (MIT, no dependencies, pinned exactly): maintained JOSE implementation on
// node:crypto, constant-time HMAC check, rejects `crit`/`b64` misuse.
//
// Refresh token: 32 bytes from the CSPRNG as base64url (43 characters), sent only in the cookie;
// the database keeps only its SHA-256 digest (refresh_tokens.token_hash bytea), looked up by digest.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { errors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import type { ApiAuthConfig } from '../../platform/config/auth.js';
import { type ApiConfig, InjectApiConfig } from '../../platform/config/config.module.js';

export const ACCESS_TOKEN_ALG = 'HS256';
export const ACCESS_TOKEN_AUDIENCE = 'tenant';
export const REFRESH_TOKEN_BYTES = 32;
/** base64url of REFRESH_TOKEN_BYTES, unpadded: the only accepted refresh-token form. */
const REFRESH_TOKEN_TEXT = /^[A-Za-z0-9_-]{43}$/;
/** Skew accepted on iat (future) and exp (past) between the instances' clocks. */
export const CLOCK_TOLERANCE_SECONDS = 5;
/** The id rule used everywhere (z.uuid()), lower-case only: the form the server issues. */
const uuid = z.uuid().refine((v) => v === v.toLowerCase());
const CLAIMS = new Set(['aud', 'tid', 'sub', 'sid', 'iat', 'exp']);
/** A compact JWS is far shorter; longer input is refused before any parsing. */
const MAX_TOKEN_LENGTH = 1024;

/** Who an access token speaks for: lower-case UUIDs, all taken from the server's own records. */
export interface AccessTokenSubject {
  readonly tid: string;
  readonly sub: string;
  readonly sid: string;
}
export interface AccessTokenClaims extends AccessTokenSubject {
  /** Issue and expiry times, seconds since the epoch (UTC). */
  readonly iat: number;
  readonly exp: number;
}

/** A token that is not a valid access token. `reason` is for the caller's logic (a client refreshes
 * on `expired`), never for the response body; the message is fixed and never quotes the token. */
export class AccessTokenError extends Error {
  override readonly name = 'AccessTokenError';
  constructor(readonly reason: 'expired' | 'invalid') {
    super(`access token ${reason}`);
  }
}

const seconds = (ms: number) => Math.floor(ms / 1000);
const isSubject = (s: AccessTokenSubject) =>
  [s.tid, s.sub, s.sid].every((id) => uuid.safeParse(id).success);

/** Signs an access token for `subject`, issued at `nowMs` (default now). */
export async function signAccessToken(
  auth: Pick<ApiAuthConfig, 'jwtSecret' | 'accessTokenTtlSeconds'>,
  subject: AccessTokenSubject,
  nowMs: number = Date.now(),
): Promise<string> {
  if (!isSubject(subject)) throw new TypeError('access token subject must be lower-case UUIDs');
  const iat = seconds(nowMs);
  return new SignJWT({ tid: subject.tid, sid: subject.sid })
    .setProtectedHeader({ alg: ACCESS_TOKEN_ALG, typ: 'JWT' })
    .setSubject(subject.sub)
    .setAudience(ACCESS_TOKEN_AUDIENCE)
    .setIssuedAt(iat)
    .setExpirationTime(iat + auth.accessTokenTtlSeconds)
    .sign(auth.jwtSecret);
}

/** The claims of a valid access token at `nowMs`; throws AccessTokenError otherwise. */
export async function verifyAccessToken(
  auth: Pick<ApiAuthConfig, 'jwtSecret' | 'accessTokenTtlSeconds'>,
  token: unknown,
  nowMs: number = Date.now(),
): Promise<AccessTokenClaims> {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) {
    throw new AccessTokenError('invalid');
  }
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, auth.jwtSecret, {
      algorithms: [ACCESS_TOKEN_ALG],
      typ: 'JWT',
      audience: ACCESS_TOKEN_AUDIENCE,
      requiredClaims: ['tid', 'sub', 'sid', 'iat', 'exp'],
      maxTokenAge: auth.accessTokenTtlSeconds, // also refuses an iat in the future
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      currentDate: new Date(nowMs),
    }));
  } catch (error) {
    throw new AccessTokenError(error instanceof errors.JWTExpired ? 'expired' : 'invalid');
  }
  const { aud, tid, sub, sid, iat, exp } = payload;
  if (
    aud !== ACCESS_TOKEN_AUDIENCE ||
    Object.keys(payload).some((claim) => !CLAIMS.has(claim)) ||
    typeof tid !== 'string' ||
    typeof sub !== 'string' ||
    typeof sid !== 'string' ||
    !isSubject({ tid, sub, sid }) ||
    !Number.isSafeInteger(iat) ||
    !Number.isSafeInteger(exp) ||
    (exp as number) - (iat as number) !== auth.accessTokenTtlSeconds
  ) {
    throw new AccessTokenError('invalid');
  }
  return { tid, sub, sid, iat: iat as number, exp: exp as number };
}

/** A new refresh token: the cookie value and the digest to store (never the token itself). */
export function generateRefreshToken(): { readonly token: string; readonly digest: Buffer } {
  const bytes = randomBytes(REFRESH_TOKEN_BYTES);
  const token = bytes.toString('base64url');
  bytes.fill(0);
  return { token, digest: digestOf(token) };
}

/** SHA-256 digest of a presented refresh token, for lookup by refresh_tokens.token_hash; undefined
 * when it is not the canonical base64url of REFRESH_TOKEN_BYTES (never looked up then). */
export function refreshTokenDigest(token: unknown): Buffer | undefined {
  if (typeof token !== 'string' || !REFRESH_TOKEN_TEXT.test(token)) return undefined;
  if (Buffer.from(token, 'base64url').toString('base64url') !== token) return undefined;
  return digestOf(token);
}

/** Constant-time equality of two digests or secrets; false (not a throw) when lengths differ. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

const digestOf = (token: string) => createHash('sha256').update(token, 'utf8').digest();

/** The functions above bound to the API's auth settings (APP_ROLE=api only). */
@Injectable()
export class TokenService {
  readonly #auth: ApiAuthConfig;

  constructor(@InjectApiConfig() config: ApiConfig) {
    if (config.auth === undefined) throw new Error('auth settings are required (APP_ROLE=api)');
    this.#auth = config.auth;
  }

  signAccessToken(subject: AccessTokenSubject, nowMs?: number): Promise<string> {
    return signAccessToken(this.#auth, subject, nowMs);
  }

  verifyAccessToken(token: unknown, nowMs?: number): Promise<AccessTokenClaims> {
    return verifyAccessToken(this.#auth, token, nowMs);
  }
}
