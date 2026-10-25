// Super Admin authentication settings (S1-15f; US-ADM-01, Q-16 (a); CLAUDE.md invariants 1
// (exception 3) and 7). Read for APP_ROLE=api only. Platform keys are provisioned independently of
// the tenant ones: their own access-token signing secret (aud = platform, S1-15i) and their own
// versioned key encrypting platform_admins.totp_secret_enc (S1-15g), never a tenant DEK, the tenant
// master keys or the tenant signing secret. Every key must differ from every other one, so a
// mix-up in provisioning fails at startup instead of letting one key open the other surface.
//
// Variables (empty = unset; values trimmed):
//   PLATFORM_JWT_SECRET_FILE     file holding base64 of at least 32 random bytes (as
//                                AUTH_JWT_SECRET_FILE, decodeJwtSecret). Required in production
//                                (see below); development/test without it: a random secret per
//                                process.
//   PLATFORM_TOTP_KEY_FILE       file holding canonical base64 of exactly 32 random bytes
//                                (`openssl rand -base64 32`), as CRYPTO_MASTER_KEY_FILE. Required in
//                                production; development/test without it: DEV_PLATFORM_TOTP_KEY,
//                                publicly known, which production refuses even from a file.
//   PLATFORM_TOTP_KEY_VERSION    1..2147483647, the version of that key (stored in each envelope
//                                header). Required in production; development/test default 1.
//   PLATFORM_TOTP_KEYRING_FILE   optional retained older TOTP keys, same JSON format and rules as
//                                CRYPTO_MASTER_KEYRING_FILE: they only decrypt, new secrets use
//                                the current key.
//   PLATFORM_JWT_SECRET, PLATFORM_TOTP_KEY (inline) are refused everywhere and scrubbed from
//   process.env (config.module.ts): they would show in `docker inspect`.
// Production: until S1-15m exposes the platform routes, an api with none of the four settings has
// no platform settings at all (fail closed: nothing can sign, encrypt or verify for the platform);
// any one of them makes the file, the version and every rule above required. S1-15m makes them
// required unconditionally.
// The refresh cookie's Secure flag follows AUTH_COOKIE_SECURE; the login IP limit and account
// lockout reuse the AUTH_* thresholds (separate limiter namespace, S1-15j). Fixed: access token
// 15 minutes (US-ADM-01); refresh 12 hours idle, 7 days absolute (shorter than a tenant session:
// a Super Admin session reaches every tenant's directory); cookie host-only, HttpOnly,
// SameSite=Strict, Path=/api/platform/auth, a name of its own.
// Errors name variables and a fixed reason only, never values, file contents or fs errors. The
// signing secret is a KeyObject; the TOTP keys are served as fresh copies (functions, like the
// master key), so JSON, util.inspect and logs never show them.
import { createSecretKey, type KeyObject, randomBytes } from 'node:crypto';
import type { LogConfigReason } from '@spamkt/logger';
import { ACCESS_TOKEN_TTL_SECONDS, decodeJwtSecret, MIN_JWT_SECRET_BYTES } from './auth.js';
import {
  copyKey,
  decodeKey,
  MAX_MASTER_KEY_VERSION,
  readKeyring,
  readSecretFile,
} from './crypto.js';

type Env = Readonly<Record<string, string | undefined>>;

export const PLATFORM_JWT_SECRET_FILE = 'PLATFORM_JWT_SECRET_FILE';
export const PLATFORM_TOTP_KEY_FILE = 'PLATFORM_TOTP_KEY_FILE';
export const PLATFORM_TOTP_KEY_VERSION = 'PLATFORM_TOTP_KEY_VERSION';
export const PLATFORM_TOTP_KEYRING_FILE = 'PLATFORM_TOTP_KEYRING_FILE';
const PLATFORM_SETTINGS = [
  PLATFORM_JWT_SECRET_FILE,
  PLATFORM_TOTP_KEY_FILE,
  PLATFORM_TOTP_KEY_VERSION,
  PLATFORM_TOTP_KEYRING_FILE,
];
/** Refused everywhere and scrubbed from process.env. */
export const PLATFORM_INLINE_SECRETS = ['PLATFORM_JWT_SECRET', 'PLATFORM_TOTP_KEY'] as const;

/**
 * DEV ONLY, publicly known (it is in this repository): base64 of the ASCII text
 * "DEV-ONLY-spamkt-platform-totp-00". Never protects real data; refused in production.
 */
export const DEV_PLATFORM_TOTP_KEY = 'REVWLU9OTFktc3BhbWt0LXBsYXRmb3JtLXRvdHAtMDA=';

export const PLATFORM_REFRESH_IDLE_TTL_SECONDS = 12 * 60 * 60;
export const PLATFORM_REFRESH_ABSOLUTE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const PLATFORM_REFRESH_COOKIE_NAME = 'spa_platform_refresh';
export const PLATFORM_REFRESH_COOKIE_PATH = '/api/platform/auth';

export interface ApiPlatformAuthConfig {
  /** HS256 key of platform access tokens (never export() it outside signing/verification). */
  readonly jwtSecret: KeyObject;
  readonly accessTokenTtlSeconds: number;
  readonly refreshIdleTtlSeconds: number;
  readonly refreshAbsoluteTtlSeconds: number;
  readonly refreshCookie: {
    readonly name: string;
    readonly path: string;
    readonly httpOnly: true;
    readonly sameSite: 'strict';
    readonly secure: boolean;
  };
  /** Version of the key encrypting new TOTP secrets; stored in each envelope header. */
  readonly totpKeyVersion: number;
  /** The current 32-byte TOTP key, as a fresh copy on every call (the caller zeroes it). */
  readonly totpKey: () => Buffer;
  /** Versions of the retained older TOTP keys, ascending; often []. */
  readonly historicalTotpKeyVersions: readonly number[];
  /** A retained older TOTP key as a fresh copy, or undefined. Never the current key. */
  readonly historicalTotpKey: (version: number) => Buffer | undefined;
}

export type PlatformAuthConfigResult =
  | { readonly ok: true; readonly value: ApiPlatformAuthConfig | undefined }
  | {
      readonly ok: false;
      readonly missing: string[];
      readonly invalid: string[];
      readonly reasons: Readonly<Record<string, LogConfigReason>>;
    };

/** The tenant keys platform keys must differ from; copies, zeroed here after the comparison. */
export interface TenantKeys {
  /** Encryption master keys, current and retained. */
  readonly masterKeys: () => readonly Buffer[];
  /** The tenant signing secret, when the tenant auth settings are valid. */
  readonly jwtSecret?: KeyObject;
  /** Whether the refresh cookie is Secure (AUTH_COOKIE_SECURE). */
  readonly cookieSecure: boolean;
}

const VERSION = /^[1-9]\d{0,9}$/;
const DIFFERENT: LogConfigReason = 'must differ from every other authentication and encryption key';
const UNREADABLE: LogConfigReason = 'unreadable: missing, not a regular file or too large';
const NOT_RANDOM: LogConfigReason =
  'not base64 of at least 32 random bytes: generate it with openssl rand -base64 48';
const same = (key: Buffer, list: readonly Buffer[]) => list.some((other) => other.equals(key));

/**
 * Parses the platform auth variables of an already normalised environment (empty values removed).
 * Outside the api (`api` false: the worker) only the inline secrets are refused; nothing is read.
 */
export function parsePlatformAuthConfig(
  env: Env,
  nodeEnv: 'development' | 'test' | 'production',
  api: boolean,
  tenant: TenantKeys,
  readFile: (path: string) => string | undefined = readSecretFile,
): PlatformAuthConfigResult {
  const production = nodeEnv === 'production';
  const missing: string[] = [];
  const invalid: string[] = [];
  const reasons: Record<string, LogConfigReason> = {};
  const refuse = (name: string, reason?: LogConfigReason) => {
    invalid.push(name);
    if (reason !== undefined) reasons[name] = reason;
  };
  for (const name of PLATFORM_INLINE_SECRETS) {
    if (env[name]?.trim()) refuse(name, `only ${name}_FILE is accepted` as LogConfigReason);
  }
  // Production without any PLATFORM_* setting: the platform surface stays off (no value, and the
  // platform key provider refuses to start) until S1-15m wires the routes and makes the settings
  // required for the api. Any one setting makes all of them required, so a partial provisioning
  // fails here instead of falling back.
  const configured = PLATFORM_SETTINGS.some((name) => env[name]?.trim());
  if (!api || (production && !configured)) {
    return invalid.length === 0
      ? { ok: true, value: undefined }
      : { ok: false, missing, invalid, reasons };
  }

  // Signing secret.
  let secret: Buffer | undefined;
  const secretFile = env[PLATFORM_JWT_SECRET_FILE]?.trim() || undefined;
  if (secretFile !== undefined) {
    const text = readFile(secretFile);
    secret = text === undefined ? undefined : decodeJwtSecret(text);
    if (secret === undefined)
      refuse(PLATFORM_JWT_SECRET_FILE, text === undefined ? UNREADABLE : NOT_RANDOM);
  } else if (production) missing.push(PLATFORM_JWT_SECRET_FILE);
  else secret = randomBytes(MIN_JWT_SECRET_BYTES);

  // TOTP key, its version and the retained keyring.
  let version = 1;
  const versionText = env[PLATFORM_TOTP_KEY_VERSION]?.trim();
  if (versionText !== undefined) {
    const parsed = Number(versionText);
    if (VERSION.test(versionText) && parsed <= MAX_MASTER_KEY_VERSION) version = parsed;
    else refuse(PLATFORM_TOTP_KEY_VERSION);
  } else if (production) missing.push(PLATFORM_TOTP_KEY_VERSION);
  let totpKey: Buffer | undefined;
  const keyFile = env[PLATFORM_TOTP_KEY_FILE]?.trim() || undefined;
  if (keyFile !== undefined) {
    const text = readFile(keyFile);
    totpKey = text === undefined ? undefined : decodeKey(text, production, DEV_PLATFORM_TOTP_KEY);
    if (totpKey === undefined) refuse(PLATFORM_TOTP_KEY_FILE);
  } else if (production) missing.push(PLATFORM_TOTP_KEY_FILE);
  else totpKey = decodeKey(DEV_PLATFORM_TOTP_KEY, false);
  let keyring: Map<number, Buffer> | undefined = new Map();
  const keyringFile = env[PLATFORM_TOTP_KEYRING_FILE]?.trim() || undefined;
  if (keyringFile !== undefined && !invalid.includes(PLATFORM_TOTP_KEY_VERSION)) {
    keyring = readKeyring(keyringFile, version, production, DEV_PLATFORM_TOTP_KEY);
    if (keyring === undefined) refuse(PLATFORM_TOTP_KEYRING_FILE);
  }

  // Every key differs from every other one: platform among themselves and from the tenant keys.
  const tenantSecret = tenant.jwtSecret?.export();
  const others = [...tenant.masterKeys(), ...(tenantSecret === undefined ? [] : [tenantSecret])];
  const current = totpKey === undefined ? [] : [totpKey];
  const retainedKeys = [...(keyring?.values() ?? [])];
  if (secret !== undefined && same(secret, [...others, ...current, ...retainedKeys])) {
    refuse(PLATFORM_JWT_SECRET_FILE, DIFFERENT);
  }
  if (totpKey !== undefined && same(totpKey, others)) refuse(PLATFORM_TOTP_KEY_FILE, DIFFERENT);
  const retainedClash = retainedKeys.some((key, i) =>
    same(key, [...others, ...current, ...retainedKeys.slice(i + 1)]),
  );
  if (retainedClash) refuse(PLATFORM_TOTP_KEYRING_FILE, DIFFERENT);
  for (const key of others) key.fill(0);

  if (
    secret === undefined ||
    totpKey === undefined ||
    keyring === undefined ||
    missing.length > 0 ||
    invalid.length > 0
  ) {
    for (const key of [...(secret === undefined ? [] : [secret]), ...current, ...retainedKeys]) {
      key.fill(0);
    }
    return { ok: false, missing, invalid, reasons };
  }
  const jwtSecret = createSecretKey(secret); // copies the bytes
  secret.fill(0);
  const material = totpKey;
  const retained = keyring;
  return {
    ok: true,
    value: Object.freeze({
      jwtSecret,
      accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
      refreshIdleTtlSeconds: PLATFORM_REFRESH_IDLE_TTL_SECONDS,
      refreshAbsoluteTtlSeconds: PLATFORM_REFRESH_ABSOLUTE_TTL_SECONDS,
      refreshCookie: Object.freeze({
        name: PLATFORM_REFRESH_COOKIE_NAME,
        path: PLATFORM_REFRESH_COOKIE_PATH,
        httpOnly: true,
        sameSite: 'strict',
        secure: tenant.cookieSecure,
      }),
      totpKeyVersion: version,
      totpKey: () => copyKey(material),
      historicalTotpKeyVersions: Object.freeze([...retained.keys()]),
      historicalTotpKey: (v: number) => {
        const key = retained.get(v);
        return key === undefined ? undefined : copyKey(key);
      },
    }),
  };
}
