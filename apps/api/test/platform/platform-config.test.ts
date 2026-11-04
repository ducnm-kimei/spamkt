// Super Admin authentication settings (S1-15f): a file-backed signing secret and a versioned TOTP
// key of their own, refused when they reuse any tenant key or each other, and the platform-bound
// key provider. Injected Env objects only (process.env is never mutated); test-only key material.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ConfigPlatformKeyProvider,
  PlatformKeyConfigError,
} from '../../src/modules/platform/auth/platform-key-provider.js';
import {
  type ApiConfig,
  ConfigError,
  type Env,
  loadApiConfig,
} from '../../src/platform/config/config.module.js';
import {
  DEV_PLATFORM_TOTP_KEY,
  PLATFORM_REFRESH_COOKIE_NAME,
  PLATFORM_REFRESH_COOKIE_PATH,
} from '../../src/platform/config/platform-auth.js';
import { DEV_MASTER_KEY } from '../../src/platform/config/crypto.js';
import { keyCheckValue, KeyProvider } from '../../src/platform/crypto/key-provider.js';

const dir = mkdtempSync(join(tmpdir(), 'spamkt-platform-auth-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const file = (content: string) => {
  const path = join(dir, `f${files++}`);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
};

// Distinct, partly non-printable 32- and 48-byte values (base64), so only the rule under test fires.
const bytes = (length: number, offset: number) =>
  Buffer.from(Array.from({ length }, (_, i) => (i * 37 + offset) % 256));
const b64 = (length: number, offset: number) => bytes(length, offset).toString('base64');
const MASTER = b64(32, 200);
const OLD_MASTER = b64(32, 100);
const TENANT_JWT = b64(48, 3);
const PLATFORM_JWT = b64(48, 11);
const TOTP = b64(32, 17);
const OLD_TOTP = b64(32, 23);
const secrets = [MASTER, OLD_MASTER, TENANT_JWT, PLATFORM_JWT, TOTP, OLD_TOTP];

const production: Env = {
  NODE_ENV: 'production',
  DB_HOST: 'db.internal',
  DB_PORT: '5432',
  DB_NAME: 'spamkt',
  DB_PASSWORD: 'db-password',
  CRYPTO_MASTER_KEY_FILE: file(MASTER),
  CRYPTO_MASTER_KEY_VERSION: '2',
  CRYPTO_MASTER_KEYRING_FILE: file(JSON.stringify({ 1: OLD_MASTER })),
  REDIS_HOST: 'redis.internal',
  PLATFORM_HOST: 'admin.spa-co.shop',
  TENANT_ROOT_DOMAIN: 'spa-co.shop',
  AUTH_JWT_SECRET_FILE: file(TENANT_JWT),
};
const platform: Env = {
  ...production,
  PLATFORM_JWT_SECRET_FILE: file(`${PLATFORM_JWT}\n`),
  PLATFORM_TOTP_KEY_FILE: file(TOTP),
  PLATFORM_TOTP_KEY_VERSION: '3',
};
const load = (env: Env) => loadApiConfig(env, { scrubSecrets: false });
function configError(env: Env): ConfigError {
  try {
    load(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    const text = `${(error as Error).message} ${JSON.stringify(error)} ${inspect(error)}`;
    for (const secret of secrets) expect(text).not.toContain(secret);
    return error as ConfigError;
  }
  throw new Error('expected a ConfigError');
}
const DIFFERENT = 'must differ from every other authentication and encryption key';

describe('platform auth settings', () => {
  it('reads the files in production: own secret and TOTP key, fixed lifetimes and cookie', () => {
    const settings = load(platform).platformAuth!;
    expect(settings.jwtSecret.export().equals(bytes(48, 11))).toBe(true);
    expect(settings.jwtSecret.equals(load(platform).auth!.jwtSecret)).toBe(false);
    expect(settings.totpKeyVersion).toBe(3);
    expect(settings.totpKey().equals(bytes(32, 17))).toBe(true);
    expect(settings.totpKey()).not.toBe(settings.totpKey()); // fresh copies
    expect(settings.historicalTotpKeyVersions).toEqual([]);
    expect(settings).toMatchObject({
      accessTokenTtlSeconds: 15 * 60,
      refreshIdleTtlSeconds: 12 * 3600,
      refreshAbsoluteTtlSeconds: 7 * 24 * 3600,
      refreshCookie: {
        name: PLATFORM_REFRESH_COOKIE_NAME,
        path: PLATFORM_REFRESH_COOKIE_PATH,
        httpOnly: true,
        sameSite: 'strict',
        secure: true,
      },
    });
    expect(PLATFORM_REFRESH_COOKIE_NAME).not.toBe(load(platform).auth!.refreshCookie.name);
    const shown = `${JSON.stringify(settings)} ${inspect(settings, { depth: 5 })}`;
    for (const secret of secrets) expect(shown).not.toContain(secret);
    expect(shown).not.toContain(bytes(32, 17).toString('hex'));
  });

  it('serves retained TOTP keys of older versions only', () => {
    const settings = load({
      ...platform,
      PLATFORM_TOTP_KEYRING_FILE: file(JSON.stringify({ 2: OLD_TOTP })),
    }).platformAuth!;
    expect(settings.historicalTotpKeyVersions).toEqual([2]);
    expect(settings.historicalTotpKey(2)?.equals(bytes(32, 23))).toBe(true);
    expect(settings.historicalTotpKey(3)).toBeUndefined(); // never the current key
    const future = configError({
      ...platform,
      PLATFORM_TOTP_KEYRING_FILE: file(JSON.stringify({ 4: OLD_TOTP })),
    });
    expect(future.invalid).toEqual(['PLATFORM_TOTP_KEYRING_FILE']);
  });

  it('development and test work without any setting: random secret, public dev TOTP key', () => {
    for (const NODE_ENV of ['development', 'test']) {
      const a = load({ NODE_ENV, DB_PASSWORD: 'x' }).platformAuth!;
      const b = load({ NODE_ENV, DB_PASSWORD: 'x' }).platformAuth!;
      expect(a.jwtSecret.equals(b.jwtSecret)).toBe(false); // per process (here: per load)
      expect(a.totpKey().toString('base64')).toBe(DEV_PLATFORM_TOTP_KEY);
      expect(a.totpKeyVersion).toBe(1);
    }
  });

  it('production without any PLATFORM_* setting has no platform settings (surface off)', () => {
    const config = load(production);
    expect(config.platformAuth).toBeUndefined();
    expect(() => new ConfigPlatformKeyProvider(config)).toThrow(PlatformKeyConfigError);
  });

  it('production with any one setting requires the others, by name only', () => {
    for (const [name, value] of [
      ['PLATFORM_JWT_SECRET_FILE', file(PLATFORM_JWT)],
      ['PLATFORM_TOTP_KEY_FILE', file(TOTP)],
      ['PLATFORM_TOTP_KEY_VERSION', '1'],
    ] as const) {
      const error = configError({ ...production, [name]: value });
      expect([...error.missing].sort()).toEqual(
        ['PLATFORM_JWT_SECRET_FILE', 'PLATFORM_TOTP_KEY_FILE', 'PLATFORM_TOTP_KEY_VERSION']
          .filter((n) => n !== name)
          .sort(),
      );
    }
  });

  it('refuses the inline secrets everywhere, worker included, and scrubs them', () => {
    for (const env of [platform, { NODE_ENV: 'test', DB_PASSWORD: 'x' }]) {
      const error = configError({
        ...env,
        PLATFORM_JWT_SECRET: PLATFORM_JWT,
        PLATFORM_TOTP_KEY: TOTP,
      });
      expect(error.invalid).toEqual(['PLATFORM_JWT_SECRET', 'PLATFORM_TOTP_KEY']);
      expect(error.reasons).toMatchObject({
        PLATFORM_JWT_SECRET: 'only PLATFORM_JWT_SECRET_FILE is accepted',
        PLATFORM_TOTP_KEY: 'only PLATFORM_TOTP_KEY_FILE is accepted',
      });
    }
    const worker = configError({ ...production, APP_ROLE: 'worker', PLATFORM_TOTP_KEY: TOTP });
    expect(worker.invalid).toEqual(['PLATFORM_TOTP_KEY']);
    const env: Record<string, string | undefined> = {
      ...platform,
      PLATFORM_JWT_SECRET: PLATFORM_JWT,
      PLATFORM_TOTP_KEY: TOTP,
    };
    expect(() => loadApiConfig(env, { scrubSecrets: true })).toThrow(ConfigError);
    expect(env).not.toHaveProperty('PLATFORM_JWT_SECRET');
    expect(env).not.toHaveProperty('PLATFORM_TOTP_KEY');
  });

  it('the worker reads and requires no platform auth settings', () => {
    const worker = {
      APP_ROLE: 'worker',
      DB_RELAY_USER: 'spa_relay',
      DB_RELAY_PASSWORD: 'relay',
      STORAGE_ENDPOINT: 'http://minio:9000',
      STORAGE_PUBLIC_ENDPOINT: 'https://files.example.vn',
      STORAGE_BUCKET: 'spamkt-test',
      STORAGE_ACCESS_KEY_ID: 'test-key',
      STORAGE_SECRET_ACCESS_KEY_FILE: file('test-secret-value'),
    };
    // Even with the api's platform settings present (and unread): none ends up in its config.
    expect(load({ ...platform, ...worker }).platformAuth).toBeUndefined();
    expect(load({ ...production, ...worker }).platformAuth).toBeUndefined();
  });

  it.each([
    ['the tenant signing secret', 'PLATFORM_JWT_SECRET_FILE', TENANT_JWT],
    ['the current master key', 'PLATFORM_JWT_SECRET_FILE', MASTER],
    ['a retained master key', 'PLATFORM_JWT_SECRET_FILE', OLD_MASTER],
    ['the platform TOTP key', 'PLATFORM_JWT_SECRET_FILE', TOTP],
    ['the current master key', 'PLATFORM_TOTP_KEY_FILE', MASTER],
    ['a retained master key', 'PLATFORM_TOTP_KEY_FILE', OLD_MASTER],
  ])('refuses a key equal to %s (%s), naming only the variable', (_, name, value) => {
    const error = configError({ ...platform, [name]: file(value) });
    expect(error.invalid).toEqual([name]);
    expect(error.reasons).toMatchObject({ [name]: DIFFERENT });
  });

  it('refuses a TOTP key equal to a (32-byte) tenant signing secret', () => {
    const error = configError({ ...platform, AUTH_JWT_SECRET_FILE: file(TOTP) });
    expect(error.invalid).toEqual(['PLATFORM_TOTP_KEY_FILE']);
    expect(error.reasons).toMatchObject({ PLATFORM_TOTP_KEY_FILE: DIFFERENT });
  });

  it('refuses a retained TOTP key equal to the current one or to a tenant key', () => {
    for (const reused of [TOTP, MASTER, OLD_MASTER]) {
      const error = configError({
        ...platform,
        PLATFORM_TOTP_KEYRING_FILE: file(JSON.stringify({ 1: OLD_TOTP, 2: reused })),
      });
      expect(error.invalid).toEqual(['PLATFORM_TOTP_KEYRING_FILE']);
    }
  });

  // Every public dev key is refused in production for every key setting, whichever it is for.
  it.each([
    ['the dev TOTP key', DEV_PLATFORM_TOTP_KEY],
    ['the dev master key', DEV_MASTER_KEY],
  ])('production refuses %s as the TOTP key and in the TOTP keyring', (_, devKey) => {
    const keyError = configError({ ...platform, PLATFORM_TOTP_KEY_FILE: file(devKey) });
    expect(keyError.invalid).toEqual(['PLATFORM_TOTP_KEY_FILE']);
    expect(keyError.reasons).toMatchObject({
      PLATFORM_TOTP_KEY_FILE: 'a public development key is refused in production',
    });
    const keyring = { PLATFORM_TOTP_KEYRING_FILE: file(JSON.stringify({ 1: devKey })) };
    expect(configError({ ...platform, ...keyring }).invalid).toEqual([
      'PLATFORM_TOTP_KEYRING_FILE',
    ]);
  });

  it.each([
    ['the dev TOTP key', DEV_PLATFORM_TOTP_KEY],
    ['the dev master key', DEV_MASTER_KEY],
  ])('production refuses %s as the master key and in the master keyring', (_, devKey) => {
    expect(configError({ ...platform, CRYPTO_MASTER_KEY_FILE: file(devKey) }).invalid).toEqual([
      'CRYPTO_MASTER_KEY_FILE',
    ]);
    const keyring = { CRYPTO_MASTER_KEYRING_FILE: file(JSON.stringify({ 1: devKey })) };
    expect(configError({ ...platform, ...keyring }).invalid).toEqual([
      'CRYPTO_MASTER_KEYRING_FILE',
    ]);
  });

  it('reports only the missing version, not the keyring that depends on it', () => {
    const error = configError({
      ...platform,
      PLATFORM_TOTP_KEY_VERSION: undefined,
      PLATFORM_TOTP_KEYRING_FILE: file(JSON.stringify({ 1: OLD_TOTP })),
    });
    expect(error.missing).toEqual(['PLATFORM_TOTP_KEY_VERSION']);
    expect(error.invalid).toEqual([]);
  });

  it('gives the TOTP key file a reason: unreadable or not a 32-byte key', () => {
    const unreadable = configError({ ...platform, PLATFORM_TOTP_KEY_FILE: join(dir, 'absent') });
    expect(unreadable.reasons).toMatchObject({
      PLATFORM_TOTP_KEY_FILE: 'unreadable: missing, not a regular file or too large',
    });
    const malformed = configError({ ...platform, PLATFORM_TOTP_KEY_FILE: file(b64(31, 5)) });
    expect(malformed.reasons).toMatchObject({
      PLATFORM_TOTP_KEY_FILE:
        'not canonical base64 of exactly 32 bytes: generate it with openssl rand -base64 32',
    });
  });

  it.each([
    ['PLATFORM_JWT_SECRET_FILE', 'a passphrase of printable text, long enough to be 32 bytes'],
    ['PLATFORM_JWT_SECRET_FILE', b64(16, 5)],
    ['PLATFORM_TOTP_KEY_FILE', b64(31, 5)],
    ['PLATFORM_TOTP_KEY_FILE', PLATFORM_JWT], // 48 bytes: not a 32-byte key
  ])('refuses a malformed %s without echoing it', (name, value) => {
    expect(configError({ ...platform, [name]: file(value) }).invalid).toEqual([name]);
  });

  it.each(['0', '-1', '1.5', '2147483648', 'v1'])('refuses PLATFORM_TOTP_KEY_VERSION=%s', (v) => {
    expect(configError({ ...platform, PLATFORM_TOTP_KEY_VERSION: v }).invalid).toEqual([
      'PLATFORM_TOTP_KEY_VERSION',
    ]);
  });

  it('refuses an unreadable file by name and reason', () => {
    const error = configError({ ...platform, PLATFORM_JWT_SECRET_FILE: join(dir, 'absent') });
    expect(error.invalid).toEqual(['PLATFORM_JWT_SECRET_FILE']);
    expect(error.reasons).toMatchObject({
      PLATFORM_JWT_SECRET_FILE: 'unreadable: missing, not a regular file or too large',
    });
  });
});

describe('ConfigPlatformKeyProvider', () => {
  const config: ApiConfig = load({
    ...platform,
    PLATFORM_TOTP_KEYRING_FILE: file(JSON.stringify({ 1: OLD_TOTP })),
  });

  it('serves the current and retained platform keys as fresh copies, nothing else', async () => {
    const provider = new ConfigPlatformKeyProvider(config);
    expect(provider).not.toBeInstanceOf(KeyProvider); // never injectable as the tenant provider
    expect(provider.currentVersion()).toBe(3);
    const current = await provider.key(3);
    expect(current.equals(bytes(32, 17))).toBe(true);
    current.fill(0);
    expect((await provider.key(3)).equals(bytes(32, 17))).toBe(true); // the caller's zeroing is local
    expect((await provider.key(1)).equals(bytes(32, 23))).toBe(true);
    await expect(provider.key(2)).rejects.toMatchObject({ code: 'CRYPTO_MASTER_KEY_UNKNOWN' });
    await expect(provider.fingerprint(2)).rejects.toMatchObject({
      code: 'CRYPTO_MASTER_KEY_UNKNOWN',
    });
  });

  it('fingerprints with the platform label, never the tenant one, and shows no key', async () => {
    const provider = new ConfigPlatformKeyProvider(config);
    const fingerprint = await provider.fingerprint(3);
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint).not.toBe(keyCheckValue(bytes(32, 17)));
    expect(fingerprint).toBe(keyCheckValue(bytes(32, 17), 'spamkt-platform-totp-kcv'));
    const shown = `${JSON.stringify(provider)} ${inspect(provider, { showHidden: true })}`;
    expect(JSON.parse(JSON.stringify(provider))).toEqual({
      provider: 'platform-config',
      version: 3,
    });
    for (const secret of secrets) expect(shown).not.toContain(secret);
  });
});
