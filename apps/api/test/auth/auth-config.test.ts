// Tenant authentication settings (S1-07a): file-only signing secret, fixed lifetimes, the refresh
// cookie and the login thresholds, over injected Env objects (process.env is never mutated).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { LOCKOUT_LEVEL_MAX } from '../../src/db/schema/index.js';
import {
  type ApiAuthConfig,
  decodeJwtSecret,
  LockoutLevelError,
  lockoutSeconds,
  parseAuthConfig,
} from '../../src/platform/config/auth.js';
import { DEV_MASTER_KEY } from '../../src/platform/config/crypto.js';
import { ConfigError, type Env, loadApiConfig } from '../../src/platform/config/config.module.js';

const dir = mkdtempSync(join(tmpdir(), 'spamkt-auth-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, content: string) => {
  const path = join(dir, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
};

// Test-only secrets: 48 distinct bytes (base64 and base64url differ: bytes 62/63 appear).
const SECRET_BYTES = Buffer.from(Array.from({ length: 48 }, (_, i) => i * 5 + 3));
const SECRET_B64 = SECRET_BYTES.toString('base64');
const SECRET_B64URL = SECRET_BYTES.toString('base64url');
// Test-only master keys: 32 distinct, partly non-printable bytes each (so only the reuse rule fires).
const keyOf = (offset: number) =>
  Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + offset) % 256)).toString('base64');
const MASTER_KEY = keyOf(200);
const OLD_MASTER_KEY = keyOf(100);
const NOT_RANDOM =
  'not base64 of at least 32 random bytes: generate it with openssl rand -base64 48';

const production: Env = {
  NODE_ENV: 'production',
  DB_HOST: 'db.internal',
  DB_PORT: '5432',
  DB_NAME: 'spamkt',
  DB_PASSWORD: 'db-password',
  CRYPTO_MASTER_KEY_FILE: file('master', MASTER_KEY),
  CRYPTO_MASTER_KEY_VERSION: '1',
  REDIS_HOST: 'redis.internal',
  PLATFORM_HOST: 'admin.spa-co.shop',
  TENANT_ROOT_DOMAIN: 'spa-co.shop',
  AUTH_JWT_SECRET_FILE: file('jwt', `${SECRET_B64}\n`),
};
/** A non-canonical alias of a 32-byte secret: same bytes, other unused low bits in the last digit. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const S32 = SECRET_BYTES.subarray(0, 32).toString('base64');
const ALIAS = `${S32.slice(0, 42)}${ALPHABET[ALPHABET.indexOf(S32[42]!) ^ 1]}=`;
const forbidden = [SECRET_B64, SECRET_B64URL, SECRET_BYTES.toString('hex'), 'inline-Secret-77'];

function configError(env: Env): ConfigError {
  try {
    loadApiConfig(env, { scrubSecrets: false });
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    const text = `${(error as Error).message} ${JSON.stringify(error)} ${inspect(error)}`;
    for (const value of forbidden) expect(text).not.toContain(value);
    return error as ConfigError;
  }
  throw new Error('expected a ConfigError');
}
const authOf = (env: Env): ApiAuthConfig => {
  const auth = loadApiConfig(env, { scrubSecrets: false }).auth;
  if (auth === undefined) throw new Error('expected auth settings');
  return auth;
};

describe('auth settings', () => {
  it('applies the story defaults and the fixed token and cookie rules', () => {
    const { jwtSecret, ...rest } = authOf(production);
    expect(jwtSecret.export().equals(SECRET_BYTES)).toBe(true);
    expect(rest).toEqual({
      accessTokenTtlSeconds: 15 * 60,
      refreshIdleTtlSeconds: 30 * 86_400,
      refreshAbsoluteTtlSeconds: 90 * 86_400,
      refreshCookie: {
        name: 'spa_refresh',
        path: '/api/auth',
        httpOnly: true,
        sameSite: 'strict',
        secure: true,
      },
      ipLimit: { maxFailures: 20, windowSeconds: 600 },
      lockout: { failureThreshold: 5, baseSeconds: 900, maxSeconds: 86_400, maxLevel: 20 },
    });
    expect(rest.lockout.maxLevel).toBe(LOCKOUT_LEVEL_MAX);
  });

  it('accepts canonical base64url too and keeps the secret in a KeyObject that never serialises', () => {
    const config = loadApiConfig(
      { ...production, AUTH_JWT_SECRET_FILE: file('jwt-url', SECRET_B64URL) },
      { scrubSecrets: false },
    );
    const auth = config.auth!;
    expect(auth.jwtSecret.type).toBe('secret');
    expect(auth.jwtSecret.symmetricKeySize).toBe(48);
    expect(auth.jwtSecret.export().equals(SECRET_BYTES)).toBe(true);
    const dumped = `${JSON.stringify(config)} ${inspect(config, { depth: 10 })}`;
    for (const value of forbidden) expect(dumped).not.toContain(value);
  });

  it('requires the secret file in production for the api only', () => {
    const env = { ...production, AUTH_JWT_SECRET_FILE: undefined };
    expect(configError(env).missing).toEqual(['AUTH_JWT_SECRET_FILE']);
    // The worker issues no token: nothing is read or required, and its config has no auth.
    const readFile = vi.fn();
    const worker = {
      ...env,
      APP_ROLE: 'worker',
      STORAGE_ENDPOINT: 'http://minio:9000',
      STORAGE_PUBLIC_ENDPOINT: 'https://files.example.vn',
      STORAGE_BUCKET: 'spamkt-test',
      STORAGE_ACCESS_KEY_ID: 'test-key',
      STORAGE_SECRET_ACCESS_KEY_FILE: file('worker-storage-secret', 'test-secret-value'),
      DB_RELAY_USER: 'spa_relay',
      DB_RELAY_PASSWORD: 'x',
    };
    expect(loadApiConfig(worker, { scrubSecrets: false }).auth).toBeUndefined();
    expect(parseAuthConfig(worker, 'production', false, undefined, readFile)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(readFile).not.toHaveBeenCalled();
    // An invalid APP_ROLE is judged as the api.
    expect(configError({ ...env, APP_ROLE: 'cron' }).missing).toEqual(['AUTH_JWT_SECRET_FILE']);
  });

  it.each(['development', 'test'])(
    'generates a random secret per load in %s when no file is set',
    (nodeEnv) => {
      const env = { NODE_ENV: nodeEnv, DB_PASSWORD: 'x' };
      const a = authOf(env).jwtSecret.export();
      const b = authOf(env).jwtSecret.export();
      expect(a).toHaveLength(32);
      expect(a.equals(b)).toBe(false);
    },
  );

  it.each([
    ['development', {}],
    ['test', {}],
    ['production', {}],
    ['worker', { APP_ROLE: 'worker', DB_RELAY_USER: 'spa_relay', DB_RELAY_PASSWORD: 'x' }],
  ])('refuses and scrubs an inline AUTH_JWT_SECRET (%s)', (name, extra) => {
    const env: Record<string, string | undefined> = {
      ...production,
      ...extra,
      NODE_ENV: name === 'worker' ? 'production' : name,
      AUTH_JWT_SECRET: 'inline-Secret-77',
    };
    let error: unknown;
    try {
      loadApiConfig(env, { scrubSecrets: true });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).invalid).toEqual(['AUTH_JWT_SECRET']);
    expect((error as Error).message).toContain(
      'AUTH_JWT_SECRET (only AUTH_JWT_SECRET_FILE is accepted)',
    );
    expect((error as Error).message).not.toContain('inline-Secret-77');
    expect(env).not.toHaveProperty('AUTH_JWT_SECRET');
  });

  it.each([
    ['missing file', join(dir, 'absent'), 'unreadable: missing, not a regular file or too large'],
    ['directory', dir, 'unreadable: missing, not a regular file or too large'],
    [
      'too large',
      file('big', 'A'.repeat(2048)),
      'unreadable: missing, not a regular file or too large',
    ],
    ['empty', file('empty', '\n'), NOT_RANDOM],
    ['31 bytes', file('short', SECRET_BYTES.subarray(0, 31).toString('base64')), NOT_RANDOM],
    ['not base64', file('text', `${SECRET_B64}!`), NOT_RANDOM],
    ['padding alias', file('alias', ALIAS), NOT_RANDOM],
    ['low entropy', file('zeros', Buffer.alloc(64).toString('base64')), NOT_RANDOM],
    ['the dev master key', file('dev-key', DEV_MASTER_KEY), NOT_RANDOM],
    [
      'a passphrase',
      file('phrase', Buffer.from('company-jwt-secret-2026-abcdefgh').toString('base64')),
      NOT_RANDOM,
    ],
    ['the master key', file('same', MASTER_KEY), 'must differ from the encryption master keys'],
  ])('refuses a secret file: %s', (_case, path, reason) => {
    const error = configError({ ...production, AUTH_JWT_SECRET_FILE: path });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: [],
      invalid: ['AUTH_JWT_SECRET_FILE'],
    });
    expect(error.message).toContain(`AUTH_JWT_SECRET_FILE (${reason})`);
    expect(error.message).not.toContain(path);
  });

  it('refuses a retained (keyring) master key as the secret', () => {
    const keyring = file('keyring', JSON.stringify({ 1: OLD_MASTER_KEY }));
    const rotated = {
      ...production,
      CRYPTO_MASTER_KEY_VERSION: '2',
      CRYPTO_MASTER_KEYRING_FILE: keyring,
    };
    expect(authOf(rotated).jwtSecret.symmetricKeySize).toBe(48);
    const error = configError({ ...rotated, AUTH_JWT_SECRET_FILE: file('old', OLD_MASTER_KEY) });
    expect(error.invalid).toEqual(['AUTH_JWT_SECRET_FILE']);
    expect(error.message).toContain('must differ from the encryption master keys');
  });

  it('accepts line-wrapped base64 (openssl rand -base64 64)', () => {
    const bytes = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 7 + 1) % 256));
    const wrapped = bytes.toString('base64').replace(/(.{64})/g, '$1\n');
    expect(wrapped.split('\n')).toHaveLength(2);
    const auth = authOf({ ...production, AUTH_JWT_SECRET_FILE: file('wrapped', `${wrapped}\r\n`) });
    expect(auth.jwtSecret.export().equals(bytes)).toBe(true);
  });

  it('decodes only canonical secrets, ignoring whitespace', () => {
    expect(decodeJwtSecret(SECRET_B64)?.equals(SECRET_BYTES)).toBe(true);
    expect(decodeJwtSecret(SECRET_B64URL)?.equals(SECRET_BYTES)).toBe(true);
    expect(
      decodeJwtSecret(` ${SECRET_B64.slice(0, 30)}\r\n${SECRET_B64.slice(30)} `)?.equals(
        SECRET_BYTES,
      ),
    ).toBe(true);
    expect(decodeJwtSecret(`${SECRET_B64URL}=`)).toBeUndefined();
    expect(Buffer.from(ALIAS, 'base64').equals(SECRET_BYTES.subarray(0, 32))).toBe(true);
    expect(decodeJwtSecret(ALIAS)).toBeUndefined();
  });

  it('allows a non-Secure cookie in development only', () => {
    const dev = { NODE_ENV: 'development', DB_PASSWORD: 'x', AUTH_COOKIE_SECURE: 'false' };
    expect(authOf(dev).refreshCookie.secure).toBe(false);
    expect(authOf({ ...dev, AUTH_COOKIE_SECURE: 'true' }).refreshCookie.secure).toBe(true);
    for (const env of [
      { ...dev, NODE_ENV: 'test' },
      { ...production, AUTH_COOKIE_SECURE: 'false' },
    ]) {
      const error = configError(env);
      expect(error.invalid).toEqual(['AUTH_COOKIE_SECURE']);
      expect(error.message).toContain('false is allowed only with NODE_ENV=development');
    }
    const bad = configError({ ...production, AUTH_COOKIE_SECURE: 'yes' });
    expect(bad.invalid).toEqual(['AUTH_COOKIE_SECURE']);
    expect(bad.message).toContain('AUTH_COOKIE_SECURE (must be true or false)');
  });

  it('reads overridden thresholds', () => {
    const auth = authOf({
      ...production,
      AUTH_LOGIN_IP_MAX_FAILURES: ' 50 ',
      AUTH_LOGIN_IP_WINDOW_SECONDS: '300',
      AUTH_LOCKOUT_THRESHOLD: '3',
      AUTH_LOCKOUT_BASE_SECONDS: '60',
      AUTH_LOCKOUT_MAX_SECONDS: '60',
    });
    expect({ ip: auth.ipLimit, lockout: auth.lockout }).toEqual({
      ip: { maxFailures: 50, windowSeconds: 300 },
      lockout: { failureThreshold: 3, baseSeconds: 60, maxSeconds: 60, maxLevel: 20 },
    });
  });

  it.each([
    ['AUTH_LOGIN_IP_MAX_FAILURES', '0'],
    ['AUTH_LOGIN_IP_MAX_FAILURES', '10001'],
    ['AUTH_LOGIN_IP_WINDOW_SECONDS', '-1'],
    ['AUTH_LOGIN_IP_WINDOW_SECONDS', '86401'],
    ['AUTH_LOCKOUT_THRESHOLD', '101'],
    ['AUTH_LOCKOUT_THRESHOLD', '5.5'],
    ['AUTH_LOCKOUT_BASE_SECONDS', '1e3'],
    ['AUTH_LOCKOUT_MAX_SECONDS', '604801'],
    ['AUTH_LOCKOUT_MAX_SECONDS', '899'],
  ])('refuses %s=%s', (name, value) => {
    const error = configError({ ...production, [name]: value });
    expect(error.invalid).toEqual([name]);
    expect(error.reasons[name]).toMatch(/^must (be a whole number|not be lower)/);
  });

  it('reports every bad auth variable at once', () => {
    const error = configError({
      ...production,
      AUTH_JWT_SECRET_FILE: undefined,
      AUTH_COOKIE_SECURE: 'false',
      AUTH_LOCKOUT_THRESHOLD: 'x',
      AUTH_LOGIN_IP_MAX_FAILURES: '0',
    });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: ['AUTH_JWT_SECRET_FILE'],
      invalid: ['AUTH_COOKIE_SECURE', 'AUTH_LOGIN_IP_MAX_FAILURES', 'AUTH_LOCKOUT_THRESHOLD'],
    });
  });
});

describe('lockoutSeconds', () => {
  const lockout = authOf(production).lockout;
  it.each([
    [0, 900],
    [1, 1800],
    [2, 3600],
    [6, 57_600],
    [7, 86_400],
    [LOCKOUT_LEVEL_MAX, 86_400],
    [LOCKOUT_LEVEL_MAX + 5, 86_400],
  ])('level %i locks for %i s', (level, seconds) => {
    expect(lockoutSeconds(lockout, level)).toBe(seconds);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60])(
    'throws LockoutLevelError for level %d',
    (level) => {
      expect(() => lockoutSeconds(lockout, level)).toThrow(LockoutLevelError);
    },
  );

  it('stops escalating at LOCKOUT_LEVEL_MAX even under a huge cap', () => {
    const wide = { ...lockout, baseSeconds: 1, maxSeconds: Number.MAX_SAFE_INTEGER };
    expect(lockoutSeconds(wide, LOCKOUT_LEVEL_MAX + 1)).toBe(2 ** LOCKOUT_LEVEL_MAX);
  });
});
