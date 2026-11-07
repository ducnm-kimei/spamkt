import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { GatewayConfigError, loadGatewayConfig, MAX_ACCOUNTS } from './config.js';

const T = '0199f000-0000-7000-8000-000000000001';
const A = '0199f000-0000-7000-8000-0000000000a1';
const B = '0199f000-0000-7000-8000-0000000000b2';
const DEV = { NODE_ENV: 'development' };
/** Production needs a Redis host; every production case below names one. */
const scratch = mkdtempSync(join(tmpdir(), 'gateway-config-'));
const master = Buffer.alloc(32, 93).toString('base64');
const keyFile = join(scratch, 'master');
writeFileSync(keyFile, master, { mode: 0o600 });
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const DB = {
  DB_HOST: 'postgres',
  DB_NAME: 'spamkt_test',
  DB_GATEWAY_PASSWORD: ' DB-PASSWORD-SENTINEL ',
};
const R = {
  REDIS_HOST: 'redis.internal',
  ...DB,
  CRYPTO_MASTER_KEY_FILE: keyFile,
  CRYPTO_MASTER_KEY_VERSION: '1',
};
const DEV_REDIS = { host: 'redis', port: 6379, db: 0, password: null };

function configError(env: Record<string, string | undefined>): GatewayConfigError {
  try {
    loadGatewayConfig(env);
  } catch (err) {
    expect(err).toBeInstanceOf(GatewayConfigError);
    return err as GatewayConfigError;
  }
  throw new Error('expected a GatewayConfigError');
}

describe('loadGatewayConfig', () => {
  it('defaults to production, requires DB accounts and keeps secrets out of serialization', () => {
    const config = loadGatewayConfig(R);
    expect(config).toMatchObject({
      nodeEnv: 'production',
      accounts: [],
      dataDir: '/data',
      credentialsKeyFile: null,
      devHttp: null,
    });
    expect(config.db?.password()).toBe(DB.DB_GATEWAY_PASSWORD);
    expect(config.crypto?.masterKey().toString('base64')).toBe(master);
    for (const text of [JSON.stringify(config), inspect(config)]) {
      expect(text).not.toContain(DB.DB_GATEWAY_PASSWORD);
      expect(text).not.toContain(master);
    }
    expect(loadGatewayConfig({ ...R, NODE_ENV: '' }).nodeEnv).toBe('production');
    expect(configError({ REDIS_HOST: 'redis' }).reasons).toHaveProperty('DB_GATEWAY_PASSWORD');
  });

  it('trims NODE_ENV and, as the API, refuses a whitespace-only one instead of production', () => {
    expect(loadGatewayConfig({ NODE_ENV: ' development\n' }).nodeEnv).toBe('development');
    expect(loadGatewayConfig({ NODE_ENV: '\ttest ' }).nodeEnv).toBe('test');
    expect(loadGatewayConfig({ ...R, NODE_ENV: ' production ' }).nodeEnv).toBe('production');
    for (const NODE_ENV of [' ', '\t\n']) {
      expect(Object.keys(configError({ ...R, NODE_ENV }).reasons)).toEqual(['NODE_ENV']);
    }
  });

  it('reads LOG_LEVEL in any case, as the API does', () => {
    expect(loadGatewayConfig({ ...DEV, LOG_LEVEL: 'DEBUG' }).logLevel).toBe('debug');
    expect(loadGatewayConfig({ ...DEV, LOG_LEVEL: ' Warn ' }).logLevel).toBe('warn');
    expect(Object.keys(configError({ ...DEV, LOG_LEVEL: 'VERBOSE' }).reasons)).toEqual([
      'LOG_LEVEL',
    ]);
  });

  it('reads development accounts as scope only and a default data directory', () => {
    const accounts = JSON.stringify([
      { tenantId: T, channelAccountId: A },
      { tenantId: T, channelAccountId: B, kind: 'zalo_personal' },
    ]);
    const config = loadGatewayConfig({ ...DEV, ZALO_ACCOUNTS: accounts, LOG_LEVEL: 'debug' });
    expect(config).toEqual({
      streamTrimAgeMs: 259_200_000,
      deadPinMaxMs: 604_800_000,
      db: null,
      crypto: null,
      nodeEnv: 'development',
      logLevel: 'debug',
      accounts: [
        { tenantId: T, channelAccountId: A, kind: 'zalo_personal' },
        { tenantId: T, channelAccountId: B, kind: 'zalo_personal' },
      ],
      dataDir: '/data',
      credentialsKeyFile: null,
      redis: DEV_REDIS,
      devHttp: null,
      scriptedSdkDir: null,
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.accounts)).toBe(true);
    expect(loadGatewayConfig({ NODE_ENV: 'test', ZALO_DATA_DIR: '/x/../zalo/' }).dataDir).toBe(
      '/zalo/',
    );
  });

  it('trims values like the API does, so `/data ` is the mounted volume, not another path', () => {
    expect(loadGatewayConfig({ ...DEV, ZALO_DATA_DIR: ' /data \n' }).dataDir).toBe('/data');
    expect(loadGatewayConfig({ ...DEV, LOG_LEVEL: ' warn ' }).logLevel).toBe('warn');
    const err = configError({ ...DEV, ZALO_DATA_DIR: ' data/ ' });
    expect(Object.keys(err.reasons)).toEqual(['ZALO_DATA_DIR']);
  });

  it('reads the credential key file path (trimmed, absolute), never a key value', () => {
    const path = ' /run/secrets/zalo_credentials_key\n';
    expect(loadGatewayConfig({ ...DEV, ZALO_CREDENTIALS_KEY_FILE: path }).credentialsKeyFile).toBe(
      '/run/secrets/zalo_credentials_key',
    );
    const err = configError({ ...DEV, ZALO_CREDENTIALS_KEY_FILE: 'REVWLU9OTFk=' });
    expect(Object.keys(err.reasons)).toEqual(['ZALO_CREDENTIALS_KEY_FILE']);
    expect(err.message).not.toContain('REVWLU9OTFk');
    const inline = configError({ ...DEV, ZALO_CREDENTIALS_KEY: 'REVWLU9OTFk=' });
    expect(Object.keys(inline.reasons)).toEqual(['ZALO_CREDENTIALS_KEY']); // unknown: refused
  });

  it('reads the fake-SDK directory (S2-21d) only outside production, as an absolute path', () => {
    const dir = ' /data/scripted-zca/\n';
    expect(loadGatewayConfig({ ...DEV, ZALO_SCRIPTED_SDK_DIR: dir }).scriptedSdkDir).toBe(
      '/data/scripted-zca/',
    );
    expect(loadGatewayConfig({ NODE_ENV: 'test' }).scriptedSdkDir).toBeNull();
    expect(Object.keys(configError({ ...DEV, ZALO_SCRIPTED_SDK_DIR: 'zca' }).reasons)).toEqual([
      'ZALO_SCRIPTED_SDK_DIR',
    ]);
    const prod = configError({ ...R, ZALO_SCRIPTED_SDK_DIR: '/data/scripted-zca' });
    expect(Object.keys(prod.reasons)).toEqual(['ZALO_SCRIPTED_SDK_DIR']);
    expect(prod.reasons.ZALO_SCRIPTED_SDK_DIR).toMatch(/development only/);
  });

  it('lowercases account UUIDs, so a case difference is neither a new account nor a duplicate', () => {
    const upper = { tenantId: T.toUpperCase(), channelAccountId: A.toUpperCase() };
    const env = { ...DEV, ZALO_ACCOUNTS: JSON.stringify([upper]) };
    expect(loadGatewayConfig(env).accounts).toEqual([
      { tenantId: T, channelAccountId: A, kind: 'zalo_personal' },
    ]);
    const twice = JSON.stringify([upper, { tenantId: T, channelAccountId: A }]);
    expect(configError({ ...DEV, ZALO_ACCOUNTS: twice }).reasons).toHaveProperty('ZALO_ACCOUNTS');
  });

  it.each([
    ['a cookie', { tenantId: T, channelAccountId: A, cookie: [{ key: 'zpw_sek', value: 's' }] }],
    ['an imei', { tenantId: T, channelAccountId: A, imei: 'imei-secret' }],
    ['credentials', { tenantId: T, channelAccountId: A, credentials: { userAgent: 'x' } }],
    ['a missing tenant', { channelAccountId: A }],
    ['a non-UUID account id (path traversal)', { tenantId: T, channelAccountId: '../../etc' }],
    ['the unimplemented zalo_oa kind', { tenantId: T, channelAccountId: A, kind: 'zalo_oa' }],
  ])('rejects an account with %s, without echoing it', (_, account) => {
    const raw = JSON.stringify([account]);
    const err = configError({ ...DEV, ZALO_ACCOUNTS: raw });
    expect(Object.keys(err.reasons)).toEqual(['ZALO_ACCOUNTS']);
    expect(err.message).toContain('ZALO_ACCOUNTS');
    for (const secret of ['zpw_sek', 'imei-secret', '../../etc', A]) {
      expect(err.message).not.toContain(secret);
    }
  });

  it.each([
    ['malformed JSON (whose parse error would quote it)', '{"cookie":"zpw_sek=SECRET"'],
    ['an object instead of a list', JSON.stringify({ tenantId: T, channelAccountId: A })],
    [
      'a duplicate account',
      JSON.stringify([0, 0].map(() => ({ tenantId: T, channelAccountId: A }))),
    ],
    [
      'too many accounts',
      JSON.stringify(
        Array.from({ length: MAX_ACCOUNTS + 1 }, (_, i) => ({
          tenantId: T,
          channelAccountId: `0199f000-0000-7000-8000-${String(i).padStart(12, '0')}`,
        })),
      ),
    ],
  ])('rejects ZALO_ACCOUNTS with %s', (_, raw) => {
    const err = configError({ ...DEV, ZALO_ACCOUNTS: raw });
    expect(Object.keys(err.reasons)).toEqual(['ZALO_ACCOUNTS']);
    expect(err.message).not.toContain('SECRET');
    expect(err.message).not.toContain('Unexpected');
  });

  it('refuses any unknown ZALO_* variable: secrets never come from the environment', () => {
    const err = configError({ ...DEV, ZALO_COOKIE: 'zpw_sek=SECRET', ZALO_IMEI: 'imei-SECRET' });
    expect(Object.keys(err.reasons)).toEqual(['ZALO_COOKIE', 'ZALO_IMEI']);
    expect(err.message).not.toContain('SECRET');
    expect(err.code).toBe('CONFIG_INVALID');
  });

  it('refuses development-only credentials and env accounts in production', () => {
    const accounts = JSON.stringify([{ tenantId: T, channelAccountId: A }]);
    for (const NODE_ENV of [undefined, '', 'production']) {
      const err = configError({
        ...R,
        NODE_ENV,
        ZALO_ACCOUNTS: accounts,
        ZALO_DATA_DIR: '/data',
        ZALO_CREDENTIALS_KEY_FILE: '/run/secrets/zalo_credentials_key',
        ZALO_DEV_HTTP: 'true',
      });
      expect(Object.keys(err.reasons)).toEqual([
        'ZALO_ACCOUNTS',
        'ZALO_CREDENTIALS_KEY_FILE',
        'ZALO_DEV_HTTP',
      ]);
    }
    // A blank value is unset, as in development: a `${ZALO_DATA_DIR:-}` passthrough starts.
    const blanks = { ZALO_ACCOUNTS: '', ZALO_DATA_DIR: ' ', ZALO_COOKIE: '' };
    expect(loadGatewayConfig({ ...R, NODE_ENV: 'production', ...blanks })).toMatchObject({
      accounts: [],
      dataDir: '/data',
    });
    expect(loadGatewayConfig({ ...DEV, ...blanks }).dataDir).toBe('/data');
  });

  it('lists every invalid variable at once, by name only', () => {
    const err = configError({
      ...R,
      NODE_ENV: 'staging-0901234567',
      LOG_LEVEL: 'verbose-0901234567',
      ZALO_DATA_DIR: 'relative/0901234567',
    });
    // An unknown NODE_ENV counts as production; the quota directory still requires an absolute path.
    expect(Object.keys(err.reasons)).toEqual(['NODE_ENV', 'LOG_LEVEL', 'ZALO_DATA_DIR']);
    expect(err.message).not.toContain('0901234567');
    expect(
      Object.keys(configError({ ...DEV, ZALO_DATA_DIR: 'relative/0901234567' }).reasons),
    ).toEqual(['ZALO_DATA_DIR']);
    expect(configError({ ...DEV, ZALO_DATA_DIR: 'relative/0901234567' }).message).not.toContain(
      '0901234567',
    );
  });

  it('serves the dev QR page only when asked, inside the container on 0.0.0.0:58080', () => {
    expect(loadGatewayConfig({ ...DEV, ZALO_DEV_HTTP: ' true ' }).devHttp).toEqual({
      host: '0.0.0.0',
      port: 58080,
      origins: ['http://127.0.0.1:58080', 'http://localhost:58080'],
    });
    const ZALO_DEV_HTTP_ORIGIN = ' http://localhost:18080 , http://127.0.0.1:18080 ';
    expect(
      loadGatewayConfig({ ...DEV, ZALO_DEV_HTTP: 'true', ZALO_DEV_HTTP_ORIGIN }).devHttp?.origins,
    ).toEqual(['http://localhost:18080', 'http://127.0.0.1:18080']);
    for (const origin of [
      'http://localhost',
      'http://localhost:58080/',
      'https://localhost:58080',
      'http://evil.example:58080',
      'http://0.0.0.0:58080',
      'http://localhost:58080,',
      'localhost:58080',
    ]) {
      const env = { ...DEV, ZALO_DEV_HTTP: 'true', ZALO_DEV_HTTP_ORIGIN: origin };
      expect(Object.keys(configError(env).reasons)).toEqual(['ZALO_DEV_HTTP_ORIGIN']);
    }
    // Off: a stale or odd origin has no effect and never blocks the gateway.
    const off = { ...DEV, ZALO_DEV_HTTP: 'false', ZALO_DEV_HTTP_ORIGIN: 'http://spa.localhost:1' };
    expect(loadGatewayConfig(off).devHttp).toBeNull();
    // Production: with the dev server off (unset or false) its origins are ignored, never refused.
    const origin = { ZALO_DEV_HTTP_ORIGIN: 'http://localhost:18080' };
    expect(loadGatewayConfig({ ...R, ...origin }).devHttp).toBeNull();
    expect(loadGatewayConfig({ ...R, ...origin, ZALO_DEV_HTTP: 'false' }).devHttp).toBeNull();
    const on = { ...R, ...origin, ZALO_DEV_HTTP: 'true' };
    expect(Object.keys(configError(on).reasons)).toEqual(['ZALO_DEV_HTTP', 'ZALO_DEV_HTTP_ORIGIN']);
    expect(loadGatewayConfig({ ...DEV, ZALO_DEV_HTTP: 'false' }).devHttp).toBeNull();
    expect(loadGatewayConfig({ NODE_ENV: 'test' }).devHttp).toBeNull();
    // Switching it off is allowed in production too (a shared .env); only enabling it is refused.
    expect(loadGatewayConfig({ ...R, ZALO_DEV_HTTP: ' false ' }).devHttp).toBeNull();
    expect(Object.keys(configError({ ...R, ZALO_DEV_HTTP: 'TRUE' }).reasons)).toEqual([
      'ZALO_DEV_HTTP',
    ]);
    for (const ZALO_DEV_HTTP of ['1', 'yes', 'TRUE', '127.0.0.1:58080']) {
      expect(Object.keys(configError({ ...DEV, ZALO_DEV_HTTP }).reasons)).toEqual([
        'ZALO_DEV_HTTP',
      ]);
    }
  });

  it('reads Redis as the API does, with a dev default host and a required production one', () => {
    const env = { ...DEV, REDIS_HOST: ' valkey ', REDIS_PORT: '6380', REDIS_DB: '15' };
    const redis = loadGatewayConfig({ ...env, REDIS_PASSWORD: 'PASS-SENTINEL' }).redis;
    expect(redis).toMatchObject({ host: 'valkey', port: 6380, db: 15 });
    expect(redis.password?.()).toBe('PASS-SENTINEL');
    expect(JSON.stringify(redis)).not.toContain('PASS-SENTINEL');
    expect(loadGatewayConfig({ ...DEV, REDIS_PASSWORD: '' }).redis.password).toBeNull();
    expect(loadGatewayConfig({ ...R, REDIS_TLS: 'false' }).redis.host).toBe('redis.internal');
    for (const NODE_ENV of [undefined, 'production']) {
      expect(configError({ ...R, NODE_ENV, REDIS_HOST: ' ' }).reasons).toEqual({
        REDIS_HOST: 'required in production',
      });
    }
  });

  it.each([
    ['REDIS_PORT', '0'],
    ['REDIS_PORT', '65536'],
    ['REDIS_PORT', '6e3'],
    ['REDIS_PORT', '-1'],
    ['REDIS_DB', '16'],
    ['REDIS_DB', '0x1'],
    ['REDIS_USERNAME', 'zalo-user-7'],
    ['REDIS_TLS', 'true'],
    ['REDIS_TLS_CA_FILE', '/run/secrets/ca.pem'],
  ])('refuses %s=%s instead of ignoring it, without echoing it', (name, raw) => {
    const err = configError({ ...DEV, [name]: raw });
    expect(Object.keys(err.reasons)).toEqual([name]);
    expect(err.message).not.toContain(raw);
  });
});

describe('stream trim age', () => {
  it.each([undefined, '', '   '])('defaults blank/unset %s to 72 hours', (v) => {
    expect(loadGatewayConfig({ ...DEV, ZALO_STREAM_TRIM_AGE_HOURS: v }).streamTrimAgeMs).toBe(
      259_200_000,
    );
  });
  it.each(['1', '720'])('accepts %s in every environment', (v) => {
    for (const env of [DEV, { ...R, NODE_ENV: 'production' }]) {
      expect(loadGatewayConfig({ ...env, ZALO_STREAM_TRIM_AGE_HOURS: v }).streamTrimAgeMs).toBe(
        Number(v) * 3_600_000,
      );
    }
  });
  it.each(['0', '721', '1.5', '-1', 'abc', '1e2'])('refuses invalid hours %s', (v) => {
    const err = configError({ ...DEV, ZALO_STREAM_TRIM_AGE_HOURS: v });
    expect(err.reasons).toEqual({ ZALO_STREAM_TRIM_AGE_HOURS: 'not an hour count 1-720' });
    expect(err.message).toBe(
      'Invalid gateway configuration: ZALO_STREAM_TRIM_AGE_HOURS (not an hour count 1-720); values are not shown',
    );
  });
});

describe('dead pin max age', () => {
  it.each([undefined, '', '   '])('defaults %s to 168 hours in every environment', (v) => {
    for (const env of [DEV, { ...R, NODE_ENV: 'production' }]) {
      expect(loadGatewayConfig({ ...env, ZALO_DEAD_PIN_MAX_HOURS: v }).deadPinMaxMs).toBe(
        604_800_000,
      );
    }
  });
  it.each(['1', '720'])('accepts %s hours in every environment', (v) => {
    for (const env of [DEV, { ...R, NODE_ENV: 'production' }]) {
      expect(loadGatewayConfig({ ...env, ZALO_DEAD_PIN_MAX_HOURS: v }).deadPinMaxMs).toBe(
        Number(v) * 3_600_000,
      );
    }
  });
  it.each(['0', '721', '2160', '2161', '1.5', '-1', 'abc', '1e2'])(
    'refuses invalid pin age %s without echoing it',
    (v) => {
      for (const env of [DEV, { ...R, NODE_ENV: 'production' }]) {
        const err = configError({ ...env, ZALO_DEAD_PIN_MAX_HOURS: v });
        expect(err.reasons).toEqual({ ZALO_DEAD_PIN_MAX_HOURS: 'not an hour count 1-720' });
        expect(err.message).toBe(
          'Invalid gateway configuration: ZALO_DEAD_PIN_MAX_HOURS (not an hour count 1-720); values are not shown',
        );
      }
    },
  );
});

describe('database account source', () => {
  it('accepts DB mode in development and production, including the production quota directory', () => {
    for (const env of [{ ...DEV, ...DB }, R]) {
      const c = loadGatewayConfig({ ...env, ZALO_DATA_DIR: '/quota' });
      expect(c.db).toMatchObject({
        host: 'postgres',
        port: 5432,
        database: 'spamkt_test',
        user: 'spa_gateway',
        max: 4,
      });
      expect(c.db?.password()).toBe(DB.DB_GATEWAY_PASSWORD);
      expect(Object.isFrozen(c.db)).toBe(true);
      expect(Object.isFrozen(c.crypto)).toBe(true);
      expect(c.dataDir).toBe('/quota');
    }
  });
  it.each(['development', 'test'])(
    'prefers explicit dev accounts over Compose DB credentials in %s',
    (NODE_ENV) => {
      const config = loadGatewayConfig({
        ...DB,
        NODE_ENV,
        ZALO_ACCOUNTS: JSON.stringify([{ tenantId: T, channelAccountId: A }]),
        ZALO_CREDENTIALS_KEY_FILE: '/dev-key',
        DB_PORT: 'invalid',
        CRYPTO_MASTER_KEY_FILE: '/missing-ignored',
      });
      expect(config.db).toBeNull();
      expect(config.crypto).toBeNull();
      expect(config.accounts).toEqual([
        { tenantId: T, channelAccountId: A, kind: 'zalo_personal' },
      ]);
      expect(config.credentialsKeyFile).toBe('/dev-key');
      expect(loadGatewayConfig({ ...DB, NODE_ENV, ZALO_ACCOUNTS: '[]' }).db).toBeNull();
      expect(configError({ ...DB, NODE_ENV, ZALO_ACCOUNTS: 'malformed' }).reasons).toHaveProperty(
        'ZALO_ACCOUNTS',
      );
    },
  );
  it('still refuses dev accounts in production and key files in DB mode', () => {
    expect(configError({ ...R, ZALO_ACCOUNTS: '[]' }).reasons).toHaveProperty('ZALO_ACCOUNTS');
    expect(
      configError({ ...DEV, ...DB, ZALO_CREDENTIALS_KEY_FILE: '/key' }).reasons
        .ZALO_CREDENTIALS_KEY_FILE,
    ).toBe('not with the database account source');
  });
  it('refuses an inline production master key without exposing secrets', () => {
    const err = configError({ ...R, CRYPTO_MASTER_KEY: master });
    expect(err.reasons).toHaveProperty('CRYPTO_MASTER_KEY');
    expect(err.message).not.toContain(master);
    expect(err.message).not.toContain(DB.DB_GATEWAY_PASSWORD);
  });
  it.each([
    ['DB_PORT', '0'],
    ['DB_PORT', '65536'],
    ['DB_PORT', '5e3'],
    ['DB_POOL_MAX', '0'],
    ['DB_POOL_MAX', '21'],
    ['DB_HOST', ''],
    ['DB_NAME', ''],
  ])('rejects invalid %s', (name, raw) => {
    expect(configError({ ...DEV, ...DB, [name!]: raw }).reasons).toHaveProperty(name!);
  });
});
