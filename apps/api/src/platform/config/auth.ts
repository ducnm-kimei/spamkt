// Tenant authentication settings (S1-07; US-TEN-01..03, architecture.md §8 decision 9, CLAUDE.md
// invariant 7): the access-token signing secret, token lifetimes, the refresh cookie and the login
// failure thresholds. Read for APP_ROLE=api only (the worker issues and checks no token).
//
// Variables (empty = unset; values trimmed):
//   AUTH_JWT_SECRET_FILE         path of a file holding the HS256 signing secret: canonical base64 or
//                                base64url of at least 32 random bytes; generate it with
//                                `openssl rand -base64 48` (line-wrapped output is fine: whitespace is
//                                ignored). Refused: fewer than 32 bytes or 16 distinct byte values,
//                                bytes that are all printable ASCII (a passphrase or a committed dev
//                                value such as DEV_MASTER_KEY, never random), and any master key of
//                                CRYPTO_MASTER_KEY* (current or retained). The ONLY source of the secret;
//                                required in production. Development/test without it: a random
//                                secret generated per process (never committed; a restart only
//                                invalidates 15-minute access tokens, refresh tokens live in the DB).
//   AUTH_JWT_SECRET              (inline) refused everywhere and scrubbed from process.env, like
//                                PUSH_VAPID_PRIVATE_KEY: it would show in `docker inspect`.
//   AUTH_COOKIE_SECURE           true (default) | false; false only with NODE_ENV=development, for the
//                                dev stack's plain-HTTP Caddy. Production cookies are always Secure.
//   AUTH_LOGIN_IP_MAX_FAILURES   failed logins per IP and tenant in the sliding window (default 20)
//   AUTH_LOGIN_IP_WINDOW_SECONDS that window (default 600 = 10 minutes)
//   AUTH_LOCKOUT_THRESHOLD       consecutive failures that lock the account (default 5)
//   AUTH_LOCKOUT_BASE_SECONDS    first lock (default 900 = 15 minutes); each later lock doubles
//   AUTH_LOCKOUT_MAX_SECONDS     cap of a lock (default 86400 = 24 hours), not below the base
// Fixed by the stories, not configurable: access token 15 minutes; refresh token 30 days sliding,
// 90 days absolute; cookie HttpOnly, SameSite=Strict, Path=/api/auth.
// Errors name variables and a fixed reason only, never values, file contents or fs errors. The secret
// is a KeyObject built once (the decoded bytes are then zeroed): JSON, util.inspect and logs show
// only its type and size, and only an explicit export() reveals it.
import { createSecretKey, type KeyObject, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { LogConfigReason } from '@spamkt/logger';
import { LOCKOUT_LEVEL_MAX } from '../../db/schema/index.js';
import { readSecretFile } from './crypto.js';

type Env = Readonly<Record<string, string | undefined>>;

export const AUTH_JWT_SECRET_FILE = 'AUTH_JWT_SECRET_FILE';
/** Refused everywhere and scrubbed from process.env. */
export const AUTH_JWT_SECRET_INLINE = 'AUTH_JWT_SECRET';
/** Fewest bytes of signing secret (HS256 uses a 256-bit key). */
export const MIN_JWT_SECRET_BYTES = 32;
/** A random 32-byte secret has about 30 distinct byte values; fewer than this is not random. */
const MIN_DISTINCT_BYTES = 16;

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_IDLE_TTL_SECONDS = 30 * 24 * 60 * 60;
export const REFRESH_ABSOLUTE_TTL_SECONDS = 90 * 24 * 60 * 60;
export const REFRESH_COOKIE_NAME = 'spa_refresh';
export const REFRESH_COOKIE_PATH = '/api/auth';

export interface ApiAuthConfig {
  /** HS256 key of tenant access tokens (never export() it outside signing/verification). */
  readonly jwtSecret: KeyObject;
  readonly accessTokenTtlSeconds: number;
  readonly refreshIdleTtlSeconds: number;
  readonly refreshAbsoluteTtlSeconds: number;
  readonly refreshCookie: {
    readonly name: string;
    readonly path: string;
    readonly httpOnly: true;
    readonly sameSite: 'strict';
    /** False only in development over plain HTTP (AUTH_COOKIE_SECURE=false). */
    readonly secure: boolean;
  };
  /** Redis sliding window of failed logins per IP (and tenant): admission is refused past it. */
  readonly ipLimit: { readonly maxFailures: number; readonly windowSeconds: number };
  /** Account lockout in user_credentials; see lockoutSeconds. */
  readonly lockout: {
    readonly failureThreshold: number;
    readonly baseSeconds: number;
    readonly maxSeconds: number;
    /** Highest lockout_level stored (the schema's CHECK): escalation stops there. */
    readonly maxLevel: number;
  };
}

export type AuthConfigResult =
  | { readonly ok: true; readonly value: ApiAuthConfig | undefined }
  | {
      readonly ok: false;
      readonly missing: string[];
      readonly invalid: string[];
      readonly reasons: Readonly<Record<string, LogConfigReason>>;
    };

const count = (max: number) =>
  z
    .string()
    .trim()
    .regex(/^[1-9]\d{0,5}$/)
    .transform(Number)
    .pipe(z.number().int().max(max));
const thresholdsSchema = z.object({
  AUTH_LOGIN_IP_MAX_FAILURES: count(10_000).default(20),
  AUTH_LOGIN_IP_WINDOW_SECONDS: count(86_400).default(600),
  AUTH_LOCKOUT_THRESHOLD: count(100).default(5),
  AUTH_LOCKOUT_BASE_SECONDS: count(86_400).default(900),
  AUTH_LOCKOUT_MAX_SECONDS: count(604_800).default(86400),
});

/** Fixed reasons, shared with the platform settings (platform-auth.ts). */
export const NOT_RANDOM: LogConfigReason =
  'not base64 of at least 32 random bytes: generate it with openssl rand -base64 48';
export const UNREADABLE_FILE: LogConfigReason =
  'unreadable: missing, not a regular file or too large';
/** Printable ASCII: 32 random bytes all in this range happen with probability (95/256)^32 < 1e-13. */
const isPrintableAscii = (bytes: Uint8Array) => bytes.every((b) => b >= 0x20 && b <= 0x7e);

/**
 * The secret's bytes when `text`, all whitespace removed (wrapped `openssl` output), is canonical
 * base64 or base64url of at least MIN_JWT_SECRET_BYTES random-looking bytes; else undefined. The
 * caller zeroes the result once it has built the key.
 */
export function decodeJwtSecret(text: string): Buffer | undefined {
  const compact = text.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) return undefined;
  const bytes = Buffer.from(compact, 'base64');
  const canonical = bytes.toString('base64') === compact || bytes.toString('base64url') === compact;
  if (
    canonical &&
    bytes.length >= MIN_JWT_SECRET_BYTES &&
    new Set(bytes).size >= MIN_DISTINCT_BYTES &&
    !isPrintableAscii(bytes)
  ) {
    return bytes;
  }
  bytes.fill(0);
  return undefined;
}

/** A lockout level that is not a non-negative integer: a caller bug, never clamped silently. */
export class LockoutLevelError extends RangeError {
  override readonly name = 'LockoutLevelError';
  constructor() {
    super('lockout level must be a non-negative integer');
  }
}

/** Duration of a lock at `level` (0 = first lock): base * 2^level, at most maxSeconds; levels past
 * maxLevel count as maxLevel. Throws LockoutLevelError for a negative, fractional or non-finite level. */
export function lockoutSeconds(lockout: ApiAuthConfig['lockout'], level: number): number {
  if (!Number.isSafeInteger(level) || level < 0) throw new LockoutLevelError();
  return Math.min(lockout.baseSeconds * 2 ** Math.min(level, lockout.maxLevel), lockout.maxSeconds);
}

/**
 * Parses the auth variables of an already normalised environment (empty values removed).
 * `masterKeys` gives copies of the encryption master keys (current and retained) when known, which
 * the signing secret must differ from; called only once a secret file decoded, and the copies are
 * zeroed after the comparison. Outside the
 * api (`api` false: the worker) only the inline secret is refused; nothing is read or required.
 */
export function parseAuthConfig(
  env: Env,
  nodeEnv: 'development' | 'test' | 'production',
  api: boolean,
  masterKeys: () => readonly Buffer[] = () => [],
  readFile: (path: string) => string | undefined = readSecretFile,
): AuthConfigResult {
  const missing: string[] = [];
  const invalid: string[] = [];
  const reasons: Record<string, LogConfigReason> = {};
  if (env[AUTH_JWT_SECRET_INLINE]?.trim()) {
    invalid.push(AUTH_JWT_SECRET_INLINE);
    reasons[AUTH_JWT_SECRET_INLINE] = 'only AUTH_JWT_SECRET_FILE is accepted';
  }
  if (!api) {
    return invalid.length === 0
      ? { ok: true, value: undefined }
      : { ok: false, missing, invalid, reasons };
  }

  let secret: Buffer | undefined;
  const file = env[AUTH_JWT_SECRET_FILE]?.trim() || undefined;
  if (file !== undefined) {
    const text = readFile(file);
    const decoded = text === undefined ? undefined : decodeJwtSecret(text);
    if (decoded !== undefined) {
      const keys = masterKeys();
      const reused = keys.some((key) => key.equals(decoded));
      for (const key of keys) key.fill(0);
      if (reused) {
        decoded.fill(0);
        reasons[AUTH_JWT_SECRET_FILE] = 'must differ from the encryption master keys';
      } else secret = decoded;
    } else {
      reasons[AUTH_JWT_SECRET_FILE] = text === undefined ? UNREADABLE_FILE : NOT_RANDOM;
    }
    if (secret === undefined) invalid.push(AUTH_JWT_SECRET_FILE);
  } else if (nodeEnv === 'production') {
    missing.push(AUTH_JWT_SECRET_FILE);
  } else {
    secret = randomBytes(MIN_JWT_SECRET_BYTES);
  }

  const secureText = env.AUTH_COOKIE_SECURE?.trim() || 'true';
  const secure = secureText === 'true';
  if (secureText !== 'true' && secureText !== 'false') {
    invalid.push('AUTH_COOKIE_SECURE');
    reasons.AUTH_COOKIE_SECURE = 'must be true or false';
  } else if (!secure && nodeEnv !== 'development') {
    invalid.push('AUTH_COOKIE_SECURE');
    reasons.AUTH_COOKIE_SECURE = 'false is allowed only with NODE_ENV=development';
  }

  const parsed = thresholdsSchema.safeParse(env);
  if (!parsed.success) {
    for (const name of new Set(parsed.error.issues.map((issue) => String(issue.path[0])))) {
      invalid.push(name);
      reasons[name] = 'must be a whole number from 1 to its documented maximum';
    }
  } else if (parsed.data.AUTH_LOCKOUT_MAX_SECONDS < parsed.data.AUTH_LOCKOUT_BASE_SECONDS) {
    invalid.push('AUTH_LOCKOUT_MAX_SECONDS');
    reasons.AUTH_LOCKOUT_MAX_SECONDS = 'must not be lower than AUTH_LOCKOUT_BASE_SECONDS';
  }

  if (secret === undefined || !parsed.success || missing.length > 0 || invalid.length > 0) {
    secret?.fill(0);
    return { ok: false, missing, invalid, reasons };
  }
  const jwtSecret = createSecretKey(secret); // copies the bytes
  secret.fill(0);
  const t = parsed.data;
  return {
    ok: true,
    value: Object.freeze({
      jwtSecret,
      accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
      refreshIdleTtlSeconds: REFRESH_IDLE_TTL_SECONDS,
      refreshAbsoluteTtlSeconds: REFRESH_ABSOLUTE_TTL_SECONDS,
      refreshCookie: Object.freeze({
        name: REFRESH_COOKIE_NAME,
        path: REFRESH_COOKIE_PATH,
        httpOnly: true,
        sameSite: 'strict',
        secure,
      }),
      ipLimit: Object.freeze({
        maxFailures: t.AUTH_LOGIN_IP_MAX_FAILURES,
        windowSeconds: t.AUTH_LOGIN_IP_WINDOW_SECONDS,
      }),
      lockout: Object.freeze({
        failureThreshold: t.AUTH_LOCKOUT_THRESHOLD,
        baseSeconds: t.AUTH_LOCKOUT_BASE_SECONDS,
        maxSeconds: t.AUTH_LOCKOUT_MAX_SECONDS,
        maxLevel: LOCKOUT_LEVEL_MAX,
      }),
    }),
  };
}
