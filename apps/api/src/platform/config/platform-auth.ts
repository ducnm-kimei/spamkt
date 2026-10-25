// Super Admin authentication settings (S1-15f; US-ADM-01, Q-16 (a); CLAUDE.md invariant 7), read
// for APP_ROLE=api only. Platform keys are provisioned apart from the tenant ones: a signing
// secret for platform access tokens (S1-15i) and a versioned key encrypting
// platform_admins.totp_secret_enc (S1-15g). Every key must differ from every other one (tenant
// signing secret, master keys current and retained), so a provisioning mix-up fails at startup.
// Variables (empty = unset; values trimmed):
//   PLATFORM_JWT_SECRET_FILE    base64 of at least 32 random bytes (decodeJwtSecret, as
//                               AUTH_JWT_SECRET_FILE); dev/test without it: random per process.
//   PLATFORM_TOTP_KEY_FILE      canonical base64 of exactly 32 bytes (`openssl rand -base64 32`);
//                               dev/test without it: DEV_PLATFORM_TOTP_KEY (public, refused in
//                               production like every public dev key).
//   PLATFORM_TOTP_KEY_VERSION   1..int4 max, stored in each envelope header; dev/test default 1.
//   PLATFORM_TOTP_KEYRING_FILE  retained older TOTP keys (decrypt only), the format and rules of
//                               CRYPTO_MASTER_KEYRING_FILE.
//   PLATFORM_JWT_SECRET, PLATFORM_TOTP_KEY (inline): refused everywhere, scrubbed from process.env.
// Production: until S1-15m exposes the routes, none of the four settings means no platform settings
// (fail closed: nothing signs, encrypts or verifies for the platform); any one makes the file, the
// version and every rule required. S1-15m requires them unconditionally.
// Reused: AUTH_COOKIE_SECURE (Secure flag) and the AUTH_* login thresholds (S1-15j). Fixed: access
// token 15 minutes; refresh 12 h idle, 7 days absolute (owner-accepted 25/10); cookie host-only,
// HttpOnly, SameSite=Strict, Path=/api/platform/auth, a name of its own. Errors name variables
// and fixed reasons only. The signing secret is a KeyObject, the TOTP keys fresh copies from
// functions: JSON, util.inspect and logs never show them.
import { createSecretKey, type KeyObject, randomBytes } from 'node:crypto';
import type { LogConfigReason } from '@spamkt/logger';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  decodeJwtSecret,
  MIN_JWT_SECRET_BYTES,
  NOT_RANDOM,
  UNREADABLE_FILE,
} from './auth.js';
import {
  copyKey,
  decodeKey,
  DEV_PLATFORM_TOTP_KEY,
  isPublicDevKey,
  readKeyring,
  readSecretFile,
  versionSchema,
} from './crypto.js';

export { DEV_PLATFORM_TOTP_KEY } from './crypto.js';

type Env = Readonly<Record<string, string | undefined>>;

export const PLATFORM_JWT_SECRET_FILE = 'PLATFORM_JWT_SECRET_FILE';
export const PLATFORM_TOTP_KEY_FILE = 'PLATFORM_TOTP_KEY_FILE';
export const PLATFORM_TOTP_KEY_VERSION = 'PLATFORM_TOTP_KEY_VERSION';
export const PLATFORM_TOTP_KEYRING_FILE = 'PLATFORM_TOTP_KEYRING_FILE';
const PLATFORM_SETTINGS = [PLATFORM_JWT_SECRET_FILE, PLATFORM_TOTP_KEY_FILE];
/** Refused everywhere and scrubbed from process.env, each with its fixed reason. */
const INLINE_REASONS = {
  PLATFORM_JWT_SECRET: 'only PLATFORM_JWT_SECRET_FILE is accepted',
  PLATFORM_TOTP_KEY: 'only PLATFORM_TOTP_KEY_FILE is accepted',
} as const satisfies Record<string, LogConfigReason>;
export const PLATFORM_INLINE_SECRETS = Object.keys(
  INLINE_REASONS,
) as (keyof typeof INLINE_REASONS)[];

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

const DIFFERENT: LogConfigReason = 'must differ from every other authentication and encryption key';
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
    if (env[name]?.trim()) refuse(name, INLINE_REASONS[name]);
  }
  // Production without any setting: no platform settings (see the header).
  const configured = [
    ...PLATFORM_SETTINGS,
    PLATFORM_TOTP_KEY_VERSION,
    PLATFORM_TOTP_KEYRING_FILE,
  ].some((name) => env[name]?.trim());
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
    if (secret === undefined) {
      refuse(PLATFORM_JWT_SECRET_FILE, text === undefined ? UNREADABLE_FILE : NOT_RANDOM);
    }
  } else if (production) missing.push(PLATFORM_JWT_SECRET_FILE);
  else secret = randomBytes(MIN_JWT_SECRET_BYTES);

  // TOTP key, its version and the retained keyring.
  let version = 1;
  const versionText = env[PLATFORM_TOTP_KEY_VERSION]?.trim();
  if (versionText !== undefined) {
    const parsed = versionSchema.safeParse(versionText);
    if (parsed.success) version = parsed.data;
    else refuse(PLATFORM_TOTP_KEY_VERSION);
  } else if (production) missing.push(PLATFORM_TOTP_KEY_VERSION);
  const versionKnown = ![...missing, ...invalid].includes(PLATFORM_TOTP_KEY_VERSION);
  let totpKey: Buffer | undefined;
  const keyFile = env[PLATFORM_TOTP_KEY_FILE]?.trim() || undefined;
  if (keyFile !== undefined) {
    const text = readFile(keyFile);
    totpKey = text === undefined ? undefined : decodeKey(text, production);
    if (totpKey === undefined) {
      refuse(
        PLATFORM_TOTP_KEY_FILE,
        text === undefined
          ? UNREADABLE_FILE
          : production && isPublicDevKey(text)
            ? 'a public development key is refused in production'
            : 'not canonical base64 of exactly 32 bytes: generate it with openssl rand -base64 32',
      );
    }
  } else if (production) missing.push(PLATFORM_TOTP_KEY_FILE);
  else totpKey = decodeKey(DEV_PLATFORM_TOTP_KEY, false);
  let keyring: Map<number, Buffer> | undefined = new Map();
  const keyringFile = env[PLATFORM_TOTP_KEYRING_FILE]?.trim() || undefined;
  // Checked against the current version only when that version is itself known (as crypto.ts).
  if (keyringFile !== undefined && versionKnown) {
    keyring = readKeyring(keyringFile, version, production);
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
