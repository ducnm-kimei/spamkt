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
import { createHash, type KeyObject, randomBytes, timingSafeEqual } from 'node:crypto';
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
const TENANT_CLAIMS = ['tid', 'sid'] as const;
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
const isId = (id: unknown): id is string => uuid.safeParse(id).success;

/** A closed token type: its audience, its id claims besides `sub`, its key and lifetime. Tenant
 * access tokens (below) and platform access tokens (modules/platform, S1-15i) are two of them, with
 * different audiences, claim sets and keys, so neither verifies as the other. */
export interface ClosedTokenType<C extends string> {
  readonly audience: string;
  readonly claims: readonly C[];
  readonly secret: KeyObject;
  readonly ttlSeconds: number;
}

/** Signs a token of `type`: header {HS256, JWT}; exactly aud, sub, the type's id claims, iat and
 * exp = iat + ttl. Every id must be a lower-case UUID (TypeError otherwise). */
export async function signClosedToken<C extends string>(
  type: ClosedTokenType<C>,
  ids: Readonly<Record<C | 'sub', string>>,
  nowMs: number = Date.now(),
): Promise<string> {
  if (![...type.claims, 'sub' as const].every((name) => isId(ids[name]))) {
    throw new TypeError('access token subject must be lower-case UUIDs');
  }
  const iat = seconds(nowMs);
  const claims = Object.fromEntries(type.claims.map((name) => [name, ids[name]]));
  return new SignJWT(claims)
    .setProtectedHeader({ alg: ACCESS_TOKEN_ALG, typ: 'JWT' })
    .setSubject(ids.sub)
    .setAudience(type.audience)
    .setIssuedAt(iat)
    .setExpirationTime(iat + type.ttlSeconds)
    .sign(type.secret);
}

/** The ids and times of a valid token of `type` at `nowMs`; throws AccessTokenError otherwise. */
export async function verifyClosedToken<C extends string>(
  type: ClosedTokenType<C>,
  token: unknown,
  nowMs: number = Date.now(),
): Promise<Record<C | 'sub', string> & { readonly iat: number; readonly exp: number }> {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) {
    throw new AccessTokenError('invalid');
  }
  const ids: string[] = [...type.claims, 'sub'];
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, type.secret, {
      algorithms: [ACCESS_TOKEN_ALG],
      typ: 'JWT',
      audience: type.audience,
      requiredClaims: [...ids, 'iat', 'exp'],
      maxTokenAge: type.ttlSeconds, // also refuses an iat in the future
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      currentDate: new Date(nowMs),
    }));
  } catch (error) {
    throw new AccessTokenError(error instanceof errors.JWTExpired ? 'expired' : 'invalid');
  }
  const { aud, iat, exp } = payload;
  const allowed = new Set([...ids, 'aud', 'iat', 'exp']);
  if (
    aud !== type.audience ||
    Object.keys(payload).some((claim) => !allowed.has(claim)) ||
    !ids.every((name) => isId(payload[name])) ||
    !Number.isSafeInteger(iat) ||
    !Number.isSafeInteger(exp) ||
    (exp as number) - (iat as number) !== type.ttlSeconds
  ) {
    throw new AccessTokenError('invalid');
  }
  const values = Object.fromEntries(ids.map((name) => [name, payload[name] as string]));
  return { ...(values as Record<C | 'sub', string>), iat: iat as number, exp: exp as number };
}

type TenantAuth = Pick<ApiAuthConfig, 'jwtSecret' | 'accessTokenTtlSeconds'>;
const tenantType = (auth: TenantAuth): ClosedTokenType<(typeof TENANT_CLAIMS)[number]> => ({
  audience: ACCESS_TOKEN_AUDIENCE,
  claims: TENANT_CLAIMS,
  secret: auth.jwtSecret,
  ttlSeconds: auth.accessTokenTtlSeconds,
});

/** Signs an access token for `subject`, issued at `nowMs` (default now). */
export function signAccessToken(
  auth: TenantAuth,
  subject: AccessTokenSubject,
  nowMs: number = Date.now(),
): Promise<string> {
  return signClosedToken(tenantType(auth), subject, nowMs);
}

/** The claims of a valid access token at `nowMs`; throws AccessTokenError otherwise. */
export async function verifyAccessToken(
  auth: TenantAuth,
  token: unknown,
  nowMs: number = Date.now(),
): Promise<AccessTokenClaims> {
  const { tid, sub, sid, iat, exp } = await verifyClosedToken(tenantType(auth), token, nowMs);
  return { tid, sub, sid, iat, exp };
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
