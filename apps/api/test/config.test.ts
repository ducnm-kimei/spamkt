// Runtime configuration: pure parsing over injected Env objects (process.env is never mutated), the
// Nest provider, and the ESLint rule that only platform/config reads process.env.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ESLint } from 'eslint';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  API_CONFIG,
  type ApiConfig,
  ApiConfigModule,
  ConfigError,
  type Env,
  InjectApiConfig,
  loadApiConfig,
  loadRedisConfig,
} from '../src/platform/config/config.module.js';
import { DEV_MASTER_KEY } from '../src/platform/config/crypto.js';
import {
  DatabaseConfigError,
  loadAppDatabaseConfig,
  loadMigratorDatabaseConfig,
} from '../src/platform/config/database.js';

const SECRET = 'sentinel-Secret-9f3b';
// Fake 32-byte master key (test only); its ASCII, base64 and hex forms must never leak.
const KEY_TEXT = 'sentinel-Master-Key-7c1d-0123456';
const KEY = Buffer.from(KEY_TEXT).toString('base64');
const KEY_FORMS = [KEY_TEXT, KEY, Buffer.from(KEY_TEXT).toString('hex')];
const PRODUCTION_INLINE =
  'invalid CRYPTO_MASTER_KEY (production accepts only CRYPTO_MASTER_KEY_FILE)';
// Production accepts the master key only from a file.
const dir = mkdtempSync(join(tmpdir(), 'spamkt-key-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, content: string) => {
  const path = join(dir, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
};
const production: Env = {
  NODE_ENV: 'production',
  DB_HOST: 'db.internal',
  DB_PORT: '6432',
  DB_NAME: 'spamkt',
  DB_USER: 'spa_app',
  DB_PASSWORD: SECRET,
  CRYPTO_MASTER_KEY_FILE: file('production-key', `${KEY}\n`),
  CRYPTO_MASTER_KEY_VERSION: '1',
  REDIS_HOST: 'redis.internal',
  PLATFORM_HOST: 'admin.spa-co.shop',
  TENANT_ROOT_DOMAIN: 'spa-co.shop',
  // Test-only signing secret (S1-07): 48 distinct bytes, never a real one.
  AUTH_JWT_SECRET_FILE: file(
    'jwt-secret',
    Buffer.from(Array.from({ length: 48 }, (_, i) => i)).toString('base64'),
  ),
};
/** Development with an inline key, which only development/test accept. */
const development: Env = {
  ...production,
  NODE_ENV: 'development',
  CRYPTO_MASTER_KEY: KEY,
  CRYPTO_MASTER_KEY_FILE: undefined,
};

function configError(env: Env): ConfigError {
  try {
    loadApiConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).not.toContain(SECRET);
    for (const form of KEY_FORMS) expect(JSON.stringify(error)).not.toContain(form);
    return error as ConfigError;
  }
  throw new Error('expected a ConfigError');
}

/** The config without its password function, for structural comparison. */
const shape = ({ nodeEnv, database: { password, ...location } }: ApiConfig) => ({
  nodeEnv,
  database: location,
  password: password(),
});

describe('loadApiConfig', () => {
  it.each(['development', 'test'])('applies dev defaults only for NODE_ENV=%s', (nodeEnv) => {
    expect(shape(loadApiConfig({ NODE_ENV: nodeEnv, DB_PASSWORD: SECRET, DB_PORT: '' }))).toEqual({
      nodeEnv,
      database: { host: 'postgres', port: 5432, database: 'spamkt', user: 'spa_app', poolMax: 10 },
      password: SECRET,
    });
  });

  it.each([{}, { NODE_ENV: '' }])('treats unset or empty NODE_ENV as production (%j)', (env) => {
    expect(configError({ ...env, DB_PASSWORD: SECRET }).missing).toEqual([
      'DB_HOST',
      'DB_NAME',
      'CRYPTO_MASTER_KEY_VERSION',
      'CRYPTO_MASTER_KEY_FILE',
      'REDIS_HOST',
      'PLATFORM_HOST',
      'TENANT_ROOT_DOMAIN',
      'AUTH_JWT_SECRET_FILE',
    ]);
    expect(loadApiConfig({ ...production, ...env }).nodeEnv).toBe('production');
  });

  it('never defaults the database password', () => {
    const error = configError({ NODE_ENV: 'development' });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: ['DB_PASSWORD'],
      invalid: [],
    });
  });

  it('reads an explicitly injected environment', () => {
    expect(shape(loadApiConfig(production))).toEqual({
      nodeEnv: 'production',
      database: {
        host: 'db.internal',
        port: 6432,
        database: 'spamkt',
        user: 'spa_app',
        poolMax: 10,
      },
      password: SECRET,
    });
  });

  it('starts in production with only the DB location and password, keys, Redis host and hosts', () => {
    const env = {
      NODE_ENV: 'production',
      DB_HOST: 'db',
      DB_NAME: 'spamkt',
      DB_PASSWORD: SECRET,
      CRYPTO_MASTER_KEY_FILE: production.CRYPTO_MASTER_KEY_FILE,
      CRYPTO_MASTER_KEY_VERSION: '1',
      REDIS_HOST: 'cache',
      PLATFORM_HOST: 'admin.spa-co.shop',
      TENANT_ROOT_DOMAIN: 'spa-co.shop',
      AUTH_JWT_SECRET_FILE: production.AUTH_JWT_SECRET_FILE,
    };
    expect(shape(loadApiConfig(env)).database).toEqual({
      host: 'db',
      port: 5432,
      database: 'spamkt',
      user: 'spa_app',
      poolMax: 10,
    });
  });

  it('requires the DB location and password in production and lists them all', () => {
    const error = configError({ NODE_ENV: 'production' });
    expect(error.missing).toEqual([
      'DB_HOST',
      'DB_NAME',
      'DB_PASSWORD',
      'CRYPTO_MASTER_KEY_VERSION',
      'CRYPTO_MASTER_KEY_FILE',
      'REDIS_HOST',
      'PLATFORM_HOST',
      'TENANT_ROOT_DOMAIN',
      'AUTH_JWT_SECRET_FILE',
    ]);
    expect(error.message).toMatch(/missing .*DB_PASSWORD/);
  });

  it('reports only NODE_ENV when it is invalid and everything else is valid', () => {
    const error = configError({ ...production, NODE_ENV: 'staging' });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: [],
      invalid: ['NODE_ENV'],
    });
  });

  it('keeps validating after an invalid NODE_ENV, by the production rules (#30)', () => {
    const error = configError({ NODE_ENV: 'staging', DB_PORT: 'x', LOG_LEVEL: 'loud' });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: [
        'DB_HOST',
        'DB_NAME',
        'DB_PASSWORD',
        'CRYPTO_MASTER_KEY_VERSION',
        'CRYPTO_MASTER_KEY_FILE',
        'REDIS_HOST',
        'PLATFORM_HOST',
        'TENANT_ROOT_DOMAIN',
        'AUTH_JWT_SECRET_FILE',
      ],
      invalid: ['NODE_ENV', 'DB_PORT', 'LOG_LEVEL'],
    });
  });

  it('applies the same DB defaults as loadAppDatabaseConfig, which the pool reads (#30)', () => {
    const env = { DB_HOST: 'db', DB_NAME: 'spamkt', DB_PASSWORD: SECRET };
    const { password, ...validated } = loadApiConfig({
      ...production,
      ...env,
      DB_PORT: undefined,
      DB_USER: undefined,
    }).database;
    expect(password()).toBe(SECRET);
    for (const omitted of [env, { ...env, DB_PORT: '', DB_USER: '', DB_POOL_MAX: '' }]) {
      expect(loadAppDatabaseConfig(omitted)).toEqual({ ...validated, password: SECRET });
    }
    expect(validated).toEqual({
      host: 'db',
      port: 5432,
      database: 'spamkt',
      user: 'spa_app',
      poolMax: 10,
    });
  });

  it.each([
    ['1', 1],
    ['100', 100],
  ])('reads DB_POOL_MAX=%s', (value, max) => {
    expect(loadApiConfig({ ...production, DB_POOL_MAX: value }).database.poolMax).toBe(max);
    expect(loadAppDatabaseConfig({ ...production, DB_POOL_MAX: value }).poolMax).toBe(max);
  });

  it.each(['0', '101', '-1', '1e1', ' 5', 'ten'])('refuses DB_POOL_MAX=%j', (value) => {
    expect(configError({ ...production, DB_POOL_MAX: value }).invalid).toEqual(['DB_POOL_MAX']);
  });

  it('keeps the password out of copies, JSON and util.inspect but usable by pg', () => {
    const config = loadApiConfig(production);
    const copies = [
      JSON.stringify(config),
      JSON.stringify({ ...config.database }),
      JSON.stringify(JSON.parse(JSON.stringify(config))),
      inspect({ ...config }, { depth: 10, showHidden: true }),
      inspect(config.database, { depth: 10, showHidden: true }),
      String(config.database.password),
    ];
    for (const text of copies) expect(text).not.toContain(SECRET);
    // pg accepts `password: () => string` (ClientConfig), so the object is passed as is.
    expect(typeof config.database.password).toBe('function');
    expect({ ...config.database }.password()).toBe(SECRET);
  });

  it('is frozen, deeply', () => {
    const config = loadApiConfig(production);
    expect(Object.isFrozen(config) && Object.isFrozen(config.database)).toBe(true);
    expect(Object.isFrozen(config.redis)).toBe(true);
  });

  it('reads Redis: dev default host, port 6379, optional password kept out of copies', () => {
    const dev = loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: SECRET, REDIS_PASSWORD: '' });
    expect(dev.redis).toEqual({ host: 'redis', port: 6379 });
    const config = loadApiConfig({
      ...production,
      REDIS_PORT: '6380',
      REDIS_PASSWORD: ` ${SECRET}`,
    });
    expect({ ...config.redis, password: undefined }).toEqual({
      host: 'redis.internal',
      port: 6380,
      password: undefined,
    });
    expect(config.redis.password?.()).toBe(` ${SECRET}`);
    const copies = [JSON.stringify(config), inspect(config, { depth: 10, showHidden: true })];
    for (const text of copies) expect(text).not.toContain(SECRET);
  });

  it.each([
    ['DB_PORT', 'x'],
    ['DB_PORT', '0'],
    ['DB_PORT', '70000'],
    ['DB_PORT', '5432abc'],
    ['DB_PORT', '1e3'],
    ['DB_PORT', ' 5432'],
    ['DB_HOST', '   '],
    ['DB_USER', 'postgres'],
    ['DB_USER', 'spa_migrator'],
    ['REDIS_PORT', 'x'],
    ['REDIS_PORT', '0'],
    ['REDIS_PORT', '70000'],
    ['REDIS_PORT', '6379abc'],
    ['REDIS_PORT', '1e3'],
    ['REDIS_PORT', ' 6379'],
    ['REDIS_HOST', '   '],
  ])('rejects %s=%j and names it without its value', (name, value) => {
    const error = configError({ ...production, [name]: value });
    expect(error.invalid).toEqual([name]);
    expect(error.message).toContain(name);
    if (value.trim().length > 2) expect(error.message).not.toContain(value.trim());
  });

  it('names a malformed secret but never echoes it', () => {
    const error = configError({ ...production, DB_PORT: SECRET, DB_HOST: '' });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: ['DB_HOST'],
      invalid: ['DB_PORT'],
    });
    expect(JSON.stringify(error)).not.toContain(SECRET);
  });

  it('keeps password whitespace verbatim', () => {
    const config = loadApiConfig({ ...production, DB_PASSWORD: '  p a s s  ' });
    expect(config.database.password()).toBe('  p a s s  ');
  });

  it('never needs or exposes migrator credentials', () => {
    const config = loadApiConfig({
      ...production,
      DB_MIGRATOR_USER: 'spa_migrator',
      DB_MIGRATOR_PASSWORD: 'migrator-sentinel',
    });
    expect(inspect(config, { depth: 10 })).not.toMatch(/migrator/);
  });
});

describe('loadApiConfig: master key', () => {
  const fromFile = (path: string): Env => ({
    ...production,
    CRYPTO_MASTER_KEY: '',
    CRYPTO_MASTER_KEY_FILE: path,
  });
  const keyOf = (config: ApiConfig) => config.crypto.masterKey().toString();
  /** The canonical text with its last data character bumped: same bytes for Node, other text. */
  const alias = `${KEY.slice(0, 42)}${String.fromCharCode(KEY.charCodeAt(42) + 1)}=`;

  it.each(['development', 'test'])('reads an inline key with its version (NODE_ENV=%s)', (n) => {
    const config = loadApiConfig({ ...development, NODE_ENV: n, CRYPTO_MASTER_KEY_VERSION: '2' });
    expect({ key: keyOf(config), version: config.crypto.masterKeyVersion }).toEqual({
      key: KEY_TEXT,
      version: 2,
    });
  });

  it('reads the key file in production', () => {
    const config = loadApiConfig(production);
    expect({ key: keyOf(config), version: config.crypto.masterKeyVersion }).toEqual({
      key: KEY_TEXT,
      version: 1,
    });
  });

  it.each([
    ['alone', { CRYPTO_MASTER_KEY_FILE: undefined }],
    ['next to a key file', {}],
  ])('refuses an inline key in production (%s), naming it without its value', (_c, extra) => {
    const error = configError({ ...production, ...extra, CRYPTO_MASTER_KEY: KEY });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: [],
      invalid: ['CRYPTO_MASTER_KEY'],
    });
    expect(error.message).toContain(`(${PRODUCTION_INLINE})`);
  });

  it('reads a secret file (trailing newline allowed) and an explicit version', () => {
    const env = { ...fromFile(file('key', `${KEY}\n`)), CRYPTO_MASTER_KEY_VERSION: '2147483647' };
    const config = loadApiConfig(env);
    expect({ key: keyOf(config), version: config.crypto.masterKeyVersion }).toEqual({
      key: KEY_TEXT,
      version: 2_147_483_647,
    });
  });

  it.each(['development', 'test'])(
    'uses the dev-only key when NODE_ENV=%s sets none',
    (nodeEnv) => {
      const config = loadApiConfig({ NODE_ENV: nodeEnv, DB_PASSWORD: SECRET });
      expect(config.crypto.masterKey().toString('base64')).toBe(DEV_MASTER_KEY);
      expect(config.crypto.masterKeyVersion).toBe(1);
      expect(config.crypto.masterKey()).toHaveLength(32);
    },
  );

  it.each([{}, { NODE_ENV: '' }, { NODE_ENV: 'production' }])(
    'never falls back to the dev key in production (%j)',
    (nodeEnv) => {
      const env = { ...production, ...nodeEnv, CRYPTO_MASTER_KEY_FILE: undefined };
      const error = configError(env);
      expect(error.missing).toEqual(['CRYPTO_MASTER_KEY_FILE']);
      expect(error.message).toContain('(missing CRYPTO_MASTER_KEY_FILE)');
      expect(configError({ ...env, CRYPTO_MASTER_KEY: DEV_MASTER_KEY }).invalid).toEqual([
        'CRYPTO_MASTER_KEY',
      ]);
      expect(configError(fromFile(file('dev-key', DEV_MASTER_KEY))).invalid).toEqual([
        'CRYPTO_MASTER_KEY_FILE',
      ]);
    },
  );

  it('requires an explicit version in production only', () => {
    const error = configError({ ...production, CRYPTO_MASTER_KEY_VERSION: '' });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: ['CRYPTO_MASTER_KEY_VERSION'],
      invalid: [],
    });
    const dev = { ...development, CRYPTO_MASTER_KEY_VERSION: undefined };
    expect(loadApiConfig(dev).crypto.masterKeyVersion).toBe(1);
  });

  it.each([`${KEY}\n`, `${KEY}\r\n`, ` ${KEY}\t`])(
    'trims surrounding whitespace of the inline key (%j)',
    (value) => {
      expect(keyOf(loadApiConfig({ ...development, CRYPTO_MASTER_KEY: value }))).toBe(KEY_TEXT);
    },
  );

  it('removes the inline key from a scrubbed environment, never from an injected one', () => {
    const env: Record<string, string | undefined> = { ...development };
    const config = loadApiConfig(env, { scrubSecrets: true });
    expect(keyOf(config)).toBe(KEY_TEXT);
    expect(env).not.toHaveProperty('CRYPTO_MASTER_KEY');
    expect(env.DB_PASSWORD).toBe(SECRET);

    const injected = { ...development };
    loadApiConfig(injected);
    expect(injected.CRYPTO_MASTER_KEY).toBe(KEY);
  });

  it.each([
    ['an invalid NODE_ENV', { NODE_ENV: 'staging' }, /invalid NODE_ENV\b/],
    ['production (inline refused)', { NODE_ENV: 'production' }, PRODUCTION_INLINE],
    ['a malformed key', { CRYPTO_MASTER_KEY: 'not-a-key' }, /invalid CRYPTO_MASTER_KEY\)/],
    ['a missing password', { DB_PASSWORD: undefined }, /missing DB_PASSWORD/],
  ])('scrubs the inline key even when loading fails on %s', (_c, extra, message) => {
    const env: Record<string, string | undefined> = { ...development, ...extra };
    expect(() => loadApiConfig(env, { scrubSecrets: true })).toThrow(message);
    expect(env).not.toHaveProperty('CRYPTO_MASTER_KEY');
  });

  it.each(['1\r', ' 2\n', '\t3 '])('trims the version %j', (version) => {
    const config = loadApiConfig({ ...production, CRYPTO_MASTER_KEY_VERSION: version });
    expect(config.crypto.masterKeyVersion).toBe(Number(version.trim()));
  });

  it.each([
    ['inline', () => development],
    ['file', () => fromFile(file('own', KEY))],
    ['dev', () => ({ NODE_ENV: 'test', DB_PASSWORD: SECRET })],
  ])('hands out %s keys in their own 32-byte allocation (not the Buffer pool)', (_c, env) => {
    const key = loadApiConfig(env()).crypto.masterKey();
    expect({ length: key.length, bytes: key.buffer.byteLength, offset: key.byteOffset }).toEqual({
      length: 32,
      bytes: 32,
      offset: 0,
    });
  });

  it.each(['development', 'test'])('refuses both sources (NODE_ENV=%s)', (n) => {
    const env = { ...fromFile(file('both', KEY)), NODE_ENV: n, CRYPTO_MASTER_KEY: KEY };
    expect(configError(env).invalid).toEqual(['CRYPTO_MASTER_KEY', 'CRYPTO_MASTER_KEY_FILE']);
  });

  it.each([
    ['not base64', `${KEY_TEXT}!`],
    ['31 bytes', Buffer.alloc(31, 7).toString('base64')],
    ['33 bytes', Buffer.alloc(33, 7).toString('base64')],
    ['unpadded', KEY.slice(0, 43)],
    ['url-safe alphabet', Buffer.alloc(32, 0xfb).toString('base64url') + '='],
    ['inner whitespace', `${KEY.slice(0, 20)} ${KEY.slice(20)}`],
    ['non-canonical padding bits', alias],
    ['hex', Buffer.from(KEY_TEXT).toString('hex')],
  ])('rejects a %s key without echoing it', (_case, value) => {
    const error = configError({ ...development, CRYPTO_MASTER_KEY: value });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: [],
      invalid: ['CRYPTO_MASTER_KEY'],
    });
    expect(JSON.stringify(error) + error.message + inspect(error)).not.toContain(value.trim());
  });

  it.each([
    ['a missing file', () => join(dir, 'missing')],
    ['a directory', () => dir],
    ['an empty file', () => file('empty', '')],
    ['an oversized file', () => file('large', `${KEY}\n`.repeat(40))],
    ['a malformed key', () => file('bad', `${KEY_TEXT}\n`)],
  ])('rejects %s with a sanitized error', (_case, path) => {
    const target = path();
    const error = configError(fromFile(target));
    expect(error.invalid).toEqual(['CRYPTO_MASTER_KEY_FILE']);
    const text = JSON.stringify(error) + error.message + inspect(error, { showHidden: true });
    for (const leak of [target, 'ENOENT', 'EISDIR', KEY_TEXT]) expect(text).not.toContain(leak);
    expect(error.cause).toBeUndefined();
  });

  it.each(['0', '-1', '1.5', '01', '4294967296', 'v1'])('rejects version %j', (version) => {
    const error = configError({ ...production, CRYPTO_MASTER_KEY_VERSION: version });
    expect(error.invalid).toEqual(['CRYPTO_MASTER_KEY_VERSION']);
  });

  it.each(['2147483648', '3000000000', '4294967295'])(
    'rejects version %j above int4 (master_key_version) by name, not value',
    (version) => {
      const error = configError({ ...production, CRYPTO_MASTER_KEY_VERSION: version });
      expect({ missing: error.missing, invalid: error.invalid }).toEqual({
        missing: [],
        invalid: ['CRYPTO_MASTER_KEY_VERSION'],
      });
      expect(error.message).toContain('CRYPTO_MASTER_KEY_VERSION');
      expect(JSON.stringify(error) + error.message + inspect(error)).not.toContain(version);
    },
  );

  it('keeps the key out of copies, JSON and util.inspect, and hands out copies', () => {
    const config = loadApiConfig(fromFile(file('secret', KEY)));
    const texts = [
      JSON.stringify(config),
      JSON.stringify({ ...config.crypto }),
      inspect({ ...config }, { depth: 10, showHidden: true }),
      inspect(config.crypto, { depth: 10, showHidden: true, customInspect: false }),
      String(config.crypto.masterKey),
    ];
    for (const text of texts) for (const form of KEY_FORMS) expect(text).not.toContain(form);
    expect(Object.isFrozen(config.crypto)).toBe(true);
    config.crypto.masterKey().fill(0);
    expect(keyOf(config)).toBe(KEY_TEXT);
  });
});

describe('loadApiConfig: retained master keyring', () => {
  // Fake retained 32-byte master keys (test only).
  const OLD_TEXT = 'sentinel-Retained-Key-1-01234567';
  const MID_TEXT = 'sentinel-Retained-Key-2-01234567';
  const OLD = Buffer.from(OLD_TEXT).toString('base64');
  const MID = Buffer.from(MID_TEXT).toString('base64');
  const LEAKS = [...KEY_FORMS, OLD_TEXT, OLD, MID_TEXT, MID];
  const current3: Env = { ...production, CRYPTO_MASTER_KEY_VERSION: '3' };
  const withRing = (content: string, env: Env = current3): Env => ({
    ...env,
    CRYPTO_MASTER_KEYRING_FILE: file(`ring-${Math.random()}`, content),
  });
  const ringError = (env: Env) => {
    const error = configError(env);
    const text = JSON.stringify(error) + error.message + inspect(error, { showHidden: true });
    for (const leak of [...LEAKS, env.CRYPTO_MASTER_KEYRING_FILE ?? '']) {
      if (leak !== '') expect(text).not.toContain(leak);
    }
    expect(error.cause).toBeUndefined();
    return { missing: error.missing, invalid: error.invalid };
  };
  const ringOnly = { missing: [], invalid: ['CRYPTO_MASTER_KEYRING_FILE'] };

  it('keeps the single-key behaviour when no keyring is configured', () => {
    for (const env of [production, development, { NODE_ENV: 'test', DB_PASSWORD: SECRET }]) {
      const { crypto } = loadApiConfig(env);
      expect(crypto.historicalMasterKeyVersions).toEqual([]);
      for (const v of [0, 1, 2, crypto.masterKeyVersion]) {
        expect(crypto.historicalMasterKey(v)).toBeUndefined();
      }
    }
    expect(loadApiConfig({ ...production, CRYPTO_MASTER_KEYRING_FILE: '' }).crypto).toMatchObject({
      historicalMasterKeyVersions: [],
    });
  });

  it('reads older versions in production, next to the current key, as fresh own copies', () => {
    const config = loadApiConfig(withRing(`{\n  "2": "${MID}",\n  "1": "${OLD}"\n}\n`));
    const { crypto } = config;
    expect(crypto.masterKeyVersion).toBe(3);
    expect(crypto.masterKey().toString()).toBe(KEY_TEXT);
    expect(crypto.historicalMasterKeyVersions).toEqual([1, 2]);
    expect(Object.isFrozen(crypto.historicalMasterKeyVersions)).toBe(true);
    expect(crypto.historicalMasterKey(1)?.toString()).toBe(OLD_TEXT);
    expect(crypto.historicalMasterKey(2)?.toString()).toBe(MID_TEXT);
    // The current version never comes from the keyring.
    expect(crypto.historicalMasterKey(3)).toBeUndefined();
    const copy = crypto.historicalMasterKey(1)!;
    expect({ bytes: copy.buffer.byteLength, offset: copy.byteOffset }).toEqual({
      bytes: 32,
      offset: 0,
    });
    copy.fill(0);
    expect(crypto.historicalMasterKey(1)?.toString()).toBe(OLD_TEXT);
    expect(crypto.historicalMasterKey(1)).not.toBe(crypto.historicalMasterKey(1));
    const texts = [
      JSON.stringify(config),
      JSON.stringify({ ...crypto }),
      inspect({ ...config }, { depth: 10, showHidden: true }),
      inspect(crypto, { depth: 10, showHidden: true, customInspect: false }),
      String(crypto.historicalMasterKey),
    ];
    for (const text of texts) for (const leak of LEAKS) expect(text).not.toContain(leak);
  });

  it('accepts a keyring in development with an explicit current version', () => {
    const env = withRing(`{"1":"${OLD}"}`, { ...development, CRYPTO_MASTER_KEY_VERSION: '2' });
    expect(loadApiConfig(env).crypto.historicalMasterKey(1)?.toString()).toBe(OLD_TEXT);
    // Default current version 1: no version is older, so any keyring is refused.
    const implicit = { ...development, CRYPTO_MASTER_KEY_VERSION: undefined };
    expect(ringError(withRing(`{"1":"${OLD}"}`, implicit))).toEqual(ringOnly);
  });

  it.each([
    ['the current version', () => `{"3":"${OLD}"}`],
    ['a future version', () => `{"4":"${OLD}"}`],
    ['a version beside a future one', () => `{"1":"${OLD}","9":"${MID}"}`],
    ['version 0', () => `{"0":"${OLD}"}`],
    ['a negative version', () => `{"-1":"${OLD}"}`],
    ['a leading zero', () => `{"01":"${OLD}"}`],
    ['an exponent', () => `{"1e0":"${OLD}"}`],
    ['a duplicate version', () => `{"1":"${OLD}","1":"${MID}"}`],
    ['a spaced duplicate', () => `{"1" : "${OLD}",\n"2":"${MID}", "1"\t:"${MID}"}`],
    ['an escaped duplicate', () => `{"1":"${OLD}","\\u0031":"${MID}"}`],
    ['a duplicate after a value holding a quote', () => `{"1":"\\":","2":"${MID}","2":"${MID}"}`],
    ['two equal retained keys', () => `{"1":"${OLD}","2":"${OLD}"}`],
    ['a retained key equal to the current key', () => `{"1":"${OLD}","2":"${KEY}"}`],
    ['the dev key', () => `{"1":"${DEV_MASTER_KEY}"}`],
    ['a 31-byte key', () => `{"1":"${Buffer.alloc(31, 7).toString('base64')}"}`],
    // Last data character bumped: non-zero padding bits, the same bytes for Node's decoder.
    [
      'a non-canonical key',
      () => `{"1":"${OLD.slice(0, 42)}${String.fromCharCode(OLD.charCodeAt(42) + 1)}="}`,
    ],
    ['a hex key', () => `{"1":"${Buffer.from(OLD_TEXT).toString('hex')}"}`],
    ['a nested object', () => `{"1":{"key":"${OLD}"}}`],
    ['a numeric value', () => `{"1":12345}`],
    ['an empty object', () => '{}'],
    ['an array', () => `["${OLD}"]`],
    ['null', () => 'null'],
    ['a bare key', () => OLD],
    ['malformed JSON', () => `{"1":"${OLD}",}`],
    ['an empty file', () => ''],
    ['an oversized file', () => `{"1":"${OLD}"${' '.repeat(8192)}}`],
  ])('refuses a keyring with %s, naming only the variable', (_case, content) => {
    expect(ringError(withRing(content()))).toEqual(ringOnly);
  });

  it('accepts at most 64 retained versions (pretty-printed)', () => {
    const ring = (n: number) =>
      JSON.stringify(
        Object.fromEntries(
          Array.from({ length: n }, (_, i) => [i + 1, Buffer.alloc(32, i + 1).toString('base64')]),
        ),
        null,
        2,
      );
    const current100 = { ...current3, CRYPTO_MASTER_KEY_VERSION: '100' };
    const versions = loadApiConfig(withRing(ring(64), current100)).crypto
      .historicalMasterKeyVersions;
    expect(versions).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));
    expect(ringError(withRing(ring(65), current100))).toEqual(ringOnly);
  });

  it('zeroes every decoded key when it refuses equal keys', () => {
    const current4 = { ...current3, CRYPTO_MASTER_KEY_VERSION: '4' };
    const allocated: Buffer[] = [];
    const alloc = Buffer.alloc.bind(Buffer);
    const spy = vi.spyOn(Buffer, 'alloc').mockImplementation((...args) => {
      const buffer = alloc(...args);
      if (buffer.length === 32) allocated.push(buffer);
      return buffer;
    });
    try {
      expect(ringError(withRing(`{"1":"${OLD}","2":"${MID}","3":"${OLD}"}`, current4))).toEqual(
        ringOnly,
      );
      expect(ringError(withRing(`{"1":"${KEY}","2":"${MID}"}`))).toEqual(ringOnly);
    } finally {
      spy.mockRestore();
    }
    expect(allocated.length).toBeGreaterThanOrEqual(4);
    for (const buffer of allocated) expect(buffer.every((byte) => byte === 0)).toBe(true);
  });

  it('ignores surrounding whitespace in the keyring and key file paths', () => {
    const ring = file('ring-spaced', `{"1":"${OLD}"}`);
    for (const padded of [` ${ring} `, `${ring}\r\n`, `\t${ring}\n`]) {
      const env = { ...current3, CRYPTO_MASTER_KEYRING_FILE: padded };
      expect(loadApiConfig(env).crypto.historicalMasterKey(1)?.toString()).toBe(OLD_TEXT);
      const keyFile = {
        ...env,
        CRYPTO_MASTER_KEY_FILE: `${production.CRYPTO_MASTER_KEY_FILE}\r\n`,
      };
      expect(loadApiConfig(keyFile).crypto.masterKey().toString()).toBe(KEY_TEXT);
    }
    const blank = { ...current3, CRYPTO_MASTER_KEYRING_FILE: ' \n' };
    expect(loadApiConfig(blank).crypto.historicalMasterKeyVersions).toEqual([]);
  });

  it.each([
    ['a missing file', () => join(dir, 'missing-ring')],
    ['a directory', () => dir],
  ])('refuses %s without the path or fs error', (_case, path) => {
    const env = { ...current3, CRYPTO_MASTER_KEYRING_FILE: path() };
    expect(ringError(env)).toEqual(ringOnly);
    const error = configError(env);
    for (const leak of ['ENOENT', 'EISDIR']) expect(error.message).not.toContain(leak);
  });

  it('reports a bad current version alone, without judging the keyring against it', () => {
    const env = withRing(`{"1":"${OLD}"}`, { ...production, CRYPTO_MASTER_KEY_VERSION: 'v3' });
    expect(ringError(env)).toEqual({ missing: [], invalid: ['CRYPTO_MASTER_KEY_VERSION'] });
    const missing = withRing(`{"1":"${OLD}"}`, { ...production, CRYPTO_MASTER_KEY_VERSION: '' });
    expect(ringError(missing)).toEqual({ missing: ['CRYPTO_MASTER_KEY_VERSION'], invalid: [] });
  });

  it('reports the keyring together with other bad variables', () => {
    const env = withRing(`{"4":"${OLD}"}`, { ...current3, CRYPTO_MASTER_KEY: KEY });
    expect(ringError(env)).toEqual({
      missing: [],
      invalid: ['CRYPTO_MASTER_KEY', 'CRYPTO_MASTER_KEYRING_FILE'],
    });
  });
});

describe('loadApiConfig: deployment mode (S0-09)', () => {
  const TENANT = '0190f3e2-7a1b-7c3d-8e4f-123456789abc';
  const failure = (env: Env) => {
    try {
      loadApiConfig(env);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      return { missing: error.missing, invalid: error.invalid, message: error.message };
    }
    throw new Error('expected a ConfigError');
  };

  it('defaults to multi_tenant (tenant from Host)', () => {
    expect(loadApiConfig(production).tenancy).toEqual({ mode: 'multi_tenant' });
    expect(loadApiConfig({ ...production, DEPLOYMENT_MODE: '' }).tenancy).toEqual({
      mode: 'multi_tenant',
    });
    expect(loadApiConfig({ ...production, DEPLOYMENT_MODE: 'multi_tenant' }).tenancy).toEqual({
      mode: 'multi_tenant',
    });
  });

  it('single_tenant takes SINGLE_TENANT_ID, lower-cased', () => {
    const env = { ...production, DEPLOYMENT_MODE: 'single_tenant' };
    expect(loadApiConfig({ ...env, SINGLE_TENANT_ID: TENANT }).tenancy).toEqual({
      mode: 'single_tenant',
      tenantId: TENANT,
    });
    expect(loadApiConfig({ ...env, SINGLE_TENANT_ID: TENANT.toUpperCase() }).tenancy).toEqual({
      mode: 'single_tenant',
      tenantId: TENANT,
    });
  });

  it.each<[string, Env, { missing: string[]; invalid: string[] }]>([
    [
      'single_tenant without an id',
      { DEPLOYMENT_MODE: 'single_tenant' },
      { missing: ['SINGLE_TENANT_ID'], invalid: [] },
    ],
    [
      'an id that is not a UUID',
      { DEPLOYMENT_MODE: 'single_tenant', SINGLE_TENANT_ID: 'spa-demo' },
      { missing: [], invalid: ['SINGLE_TENANT_ID'] },
    ],
    [
      'an id padded with spaces',
      { DEPLOYMENT_MODE: 'single_tenant', SINGLE_TENANT_ID: ` ${TENANT}` },
      { missing: [], invalid: ['SINGLE_TENANT_ID'] },
    ],
    [
      'an id in multi_tenant mode (unused)',
      { SINGLE_TENANT_ID: TENANT },
      { missing: [], invalid: ['SINGLE_TENANT_ID'] },
    ],
    [
      'an unknown mode',
      { DEPLOYMENT_MODE: 'single' },
      { missing: [], invalid: ['DEPLOYMENT_MODE'] },
    ],
    [
      'an upper-case mode (the id is not judged against an invalid mode)',
      { DEPLOYMENT_MODE: 'SINGLE_TENANT', SINGLE_TENANT_ID: TENANT },
      { missing: [], invalid: ['DEPLOYMENT_MODE'] },
    ],
    [
      'an invalid mode with a malformed id: only the mode is flagged',
      { DEPLOYMENT_MODE: 'single', SINGLE_TENANT_ID: 'spa-demo' },
      { missing: [], invalid: ['DEPLOYMENT_MODE'] },
    ],
    [
      'an id that is not a valid UUID for withTenant (tenantIdSchema)',
      {
        DEPLOYMENT_MODE: 'single_tenant',
        SINGLE_TENANT_ID: '0190f3e2-7a1b-7c3d-8e4f-12345678zzzz',
      },
      { missing: [], invalid: ['SINGLE_TENANT_ID'] },
    ],
  ])('refuses %s, naming the variables only', (_name, over, expected) => {
    const result = failure({ ...production, ...over });
    expect({ missing: result.missing, invalid: result.invalid }).toEqual(expected);
    expect(result.message).not.toContain('spa-demo');
    expect(result.message).not.toContain(TENANT);
  });

  it('lists a bad mode together with other bad variables', () => {
    const result = failure({ ...production, DEPLOYMENT_MODE: 'x', LOG_LEVEL: 'loud' });
    expect(result.invalid).toEqual(expect.arrayContaining(['DEPLOYMENT_MODE', 'LOG_LEVEL']));
  });
});

describe('loadRedisConfig (make outbox-replay)', () => {
  it('reads REDIS_* alone, with production rules whatever NODE_ENV says', () => {
    const redis = loadRedisConfig({ REDIS_HOST: 'cache', REDIS_PASSWORD: SECRET });
    expect(redis).toEqual({ host: 'cache', port: 6379, password: expect.any(Function) });
    expect(redis.password?.()).toBe(SECRET);
    expect(JSON.stringify(redis)).not.toContain(SECRET);
    // No dev default host, no database, crypto or push settings needed.
    for (const NODE_ENV of ['development', 'test', undefined]) {
      expect(() => loadRedisConfig({ NODE_ENV })).toThrow(ConfigError);
      expect(() => loadRedisConfig({ NODE_ENV })).toThrow(/missing REDIS_HOST/);
    }
    expect(() => loadRedisConfig({ REDIS_HOST: 'cache', REDIS_PORT: '0x10' })).toThrow(
      /invalid REDIS_PORT/,
    );
    expect(() => loadRedisConfig({ REDIS_HOST: 'cache', REDIS_USERNAME: 'u' })).toThrow(
      /invalid REDIS_USERNAME/,
    );
  });
});

describe('database parsers (migration tooling)', () => {
  const location = { DB_HOST: 'h', DB_PORT: '5432', DB_NAME: 'n' };

  it('keep their behaviour and error contract', () => {
    expect(
      loadMigratorDatabaseConfig({
        ...location,
        DB_MIGRATOR_USER: 'spa_migrator',
        DB_MIGRATOR_PASSWORD: SECRET,
      }),
    ).toMatchObject({ user: 'spa_migrator', password: SECRET });
    expect(() =>
      loadAppDatabaseConfig({ ...location, DB_USER: 'spa_app', DB_PASSWORD: '' }),
    ).toThrow(new DatabaseConfigError('application', ['DB_PASSWORD']));
    expect(() =>
      loadAppDatabaseConfig({ ...location, DB_USER: 'spa_app', DB_PASSWORD: '' }),
    ).toThrow('Invalid application database configuration: DB_PASSWORD');
  });
});

describe('ApiConfigModule', () => {
  it('provides a frozen copy of the configuration to any provider', async () => {
    @Controller()
    class Reader {
      constructor(@InjectApiConfig() readonly config: ApiConfig) {}
      @Get() noop() {}
    }
    @Module({ controllers: [Reader] })
    class Feature {}

    const config = loadApiConfig(production);
    const app = await NestFactory.createApplicationContext(
      { module: Feature, imports: [ApiConfigModule.forRoot(config)] },
      { logger: false, abortOnError: false },
    );
    try {
      const provided = app.get<ApiConfig>(API_CONFIG);
      expect(app.get(Reader).config).toBe(provided);
      expect(shape(provided)).toEqual(shape(config));
      expect(Object.isFrozen(provided) && Object.isFrozen(provided.database)).toBe(true);
      expect(JSON.stringify(provided)).not.toContain(SECRET);
      expect(Object.isFrozen(provided.crypto) && Object.isFrozen(provided.tenancy)).toBe(true);
      expect(provided.tenancy).toEqual({ mode: 'multi_tenant' });
      expect(provided.crypto.masterKey().toString()).toBe(KEY_TEXT);
      for (const form of KEY_FORMS) expect(inspect(provided, { depth: 10 })).not.toContain(form);
    } finally {
      await app.close();
    }
  });
});

describe('process.env boundary (ESLint)', () => {
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('../../../', import.meta.url)) });
  const ruleIds = async (code: string, filePath: string) =>
    (await eslint.lintText(code, { filePath }))[0]?.messages.map((m) => m.ruleId) ?? [];

  it.each([
    ['const a = process.env.DB_PASSWORD;\nexport { a };\n', 'no-restricted-properties'],
    ["import { env } from 'node:process';\nexport const a = env;\n", 'no-restricted-imports'],
    ["import { env } from 'process';\nexport const a = env;\n", 'no-restricted-imports'],
  ])('rejects %j outside platform/config', async (code, rule) => {
    expect(await ruleIds(code, 'apps/api/src/modules/chat/chat.service.ts')).toContain(rule);
    expect(await ruleIds(code, 'apps/api/src/platform/config/x.ts')).toEqual([]);
  });
});

describe('TRUST_PROXY', () => {
  const dev = { NODE_ENV: 'development', DB_PASSWORD: SECRET };

  it('trusts no proxy when unset, empty or false', () => {
    for (const value of [undefined, '', 'false']) {
      expect(loadApiConfig({ ...dev, TRUST_PROXY: value }).trustProxy).toBeUndefined();
    }
  });

  it('accepts named ranges, IPs and CIDR ranges, comma-separated', () => {
    const value = ' loopback, uniquelocal ,10.0.0.1,172.18.0.0/16,fd00::/8,::1 ';
    expect(loadApiConfig({ ...dev, TRUST_PROXY: value }).trustProxy).toEqual([
      'loopback',
      'uniquelocal',
      '10.0.0.1',
      '172.18.0.0/16',
      'fd00::/8',
      '::1',
    ]);
  });

  it.each([
    'true',
    '1',
    '2',
    '0.0.0.0/0',
    '::/0',
    '10.0.0.0/33',
    '10.0.0.0/8/1',
    'caddy',
    'loopback,',
    '*',
  ])('refuses %s (it would trust a client header, or is no address)', (value) => {
    const error = configError({ ...dev, TRUST_PROXY: value });
    expect(error.invalid).toEqual(['TRUST_PROXY']);
    expect(error.message).not.toContain(value);
  });
});

describe('PLATFORM_HOST and TENANT_ROOT_DOMAIN (S1-03h)', () => {
  const dev = { NODE_ENV: 'development', DB_PASSWORD: SECRET };
  const hosts = ({ platformHost, tenantRootDomain }: ApiConfig) => ({
    platformHost,
    tenantRootDomain,
  });

  it.each(['development', 'test'])('defaults to the dev hosts for NODE_ENV=%s', (nodeEnv) => {
    expect(hosts(loadApiConfig({ ...dev, NODE_ENV: nodeEnv, PLATFORM_HOST: '' }))).toEqual({
      platformHost: 'admin.spa.localhost',
      tenantRootDomain: 'spa.localhost',
    });
  });

  it('accepts the owner-selected production domains, explicitly set', () => {
    expect(hosts(loadApiConfig(production))).toEqual({
      platformHost: 'admin.spa-co.shop',
      tenantRootDomain: 'spa-co.shop',
    });
    expect(hosts(loadApiConfig({ ...production, PLATFORM_HOST: ' ops.example.vn ' }))).toEqual({
      platformHost: 'ops.example.vn',
      tenantRootDomain: 'spa-co.shop',
    });
  });

  it('requires both in production, with no default', () => {
    const error = configError({ ...production, PLATFORM_HOST: undefined, TENANT_ROOT_DOMAIN: '' });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: ['PLATFORM_HOST', 'TENANT_ROOT_DOMAIN'],
      invalid: [],
    });
  });

  it.each([
    'https://admin.spa-co.shop',
    'admin.spa-co.shop:443',
    'admin.spa-co.shop/platform',
    'Admin.Spa-Co.Shop',
    'admin.spa-co.shop.',
    'admin..spa-co.shop',
    '-admin.spa-co.shop',
    'admin_spa.shop',
    'user@admin.spa-co.shop',
    'localhost',
    '127.0.0.1',
    '[::1]',
    '*.spa-co.shop',
    'quản-trị.spa-co.shop',
    `${'a'.repeat(64)}.spa-co.shop`,
  ])('refuses %s for either variable, naming the variable only', (value) => {
    for (const name of ['PLATFORM_HOST', 'TENANT_ROOT_DOMAIN']) {
      const error = configError({ ...production, [name]: value });
      expect({ missing: error.missing, invalid: error.invalid }).toEqual({
        missing: [],
        invalid: [name],
      });
      expect(error.message).not.toContain(value);
    }
  });

  it('neither requires nor keeps them for the worker, which serves no HTTP', () => {
    const worker = {
      ...production,
      APP_ROLE: 'worker',
      STORAGE_ENDPOINT: 'http://minio:9000',
      STORAGE_PUBLIC_ENDPOINT: 'https://files.example.vn',
      STORAGE_BUCKET: 'spamkt-test',
      STORAGE_ACCESS_KEY_ID: 'test-key',
      STORAGE_SECRET_ACCESS_KEY_FILE: file('worker-storage-secret', 'test-secret-value'),
      DB_RELAY_USER: 'spa_relay',
      DB_RELAY_PASSWORD: SECRET,
      PLATFORM_HOST: undefined,
      TENANT_ROOT_DOMAIN: undefined,
    };
    const config = loadApiConfig(worker);
    expect(config.role).toBe('worker');
    expect(hosts(config)).toEqual({ platformHost: undefined, tenantRootDomain: undefined });
    // Not even validated: a worker sharing the api's environment file starts either way.
    expect(hosts(loadApiConfig({ ...worker, PLATFORM_HOST: 'x y' }))).toEqual({
      platformHost: undefined,
      tenantRootDomain: undefined,
    });
  });

  it('refuses the platform host as the tenants root domain', () => {
    const same = { ...production, PLATFORM_HOST: 'spa-co.shop' };
    expect(configError(same).invalid).toEqual(['PLATFORM_HOST']);
    expect(configError({ ...dev, TENANT_ROOT_DOMAIN: 'admin.spa.localhost' }).invalid).toEqual([
      'PLATFORM_HOST',
    ]);
  });

  it('lists bad hosts together with the other bad variables', () => {
    const error = configError({ ...production, DB_PORT: 'x', PLATFORM_HOST: 'a b' });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: [],
      invalid: ['DB_PORT', 'PLATFORM_HOST'],
    });
  });

  it('keeps both in the frozen module value', async () => {
    const app = await NestFactory.createApplicationContext(
      ApiConfigModule.forRoot(loadApiConfig(production)),
      { logger: false },
    );
    try {
      expect(hosts(app.get<ApiConfig>(API_CONFIG))).toEqual(hosts(loadApiConfig(production)));
    } finally {
      await app.close();
    }
  });
});

describe('worker media storage configuration', () => {
  const worker = {
    NODE_ENV: 'test',
    APP_ROLE: 'worker',
    DB_HOST: 'postgres',
    DB_PORT: '5432',
    DB_NAME: 'spamkt_test',
    DB_PASSWORD: SECRET,
    DB_RELAY_USER: 'spa_relay',
    DB_RELAY_PASSWORD: SECRET,
  };
  it('requires storage for a production worker before starting any services', () => {
    const error = configError({
      ...production,
      APP_ROLE: 'worker',
      DB_RELAY_USER: 'spa_relay',
      DB_RELAY_PASSWORD: SECRET,
    });
    expect(error.missing).toEqual([
      'STORAGE_ENDPOINT',
      'STORAGE_PUBLIC_ENDPOINT',
      'STORAGE_BUCKET',
      'STORAGE_ACCESS_KEY_ID',
      'STORAGE_SECRET_ACCESS_KEY_FILE',
    ]);
  });
  it('accepts fully configured production worker storage', () => {
    const config = loadApiConfig({
      ...production,
      APP_ROLE: 'worker',
      DB_RELAY_USER: 'spa_relay',
      DB_RELAY_PASSWORD: SECRET,
      STORAGE_ENDPOINT: 'http://minio:9000',
      STORAGE_PUBLIC_ENDPOINT: 'https://files.example.vn',
      STORAGE_BUCKET: 'spamkt-test',
      STORAGE_ACCESS_KEY_ID: 'test-key',
      STORAGE_SECRET_ACCESS_KEY_FILE: file('storage-secret', 'test-secret-value'),
    });
    expect(config.storage?.bucket).toBe('spamkt-test');
  });
  it.each(['development', 'test'])(
    'allows missing storage with explicit NODE_ENV=%s',
    (nodeEnv) => {
      expect(loadApiConfig({ ...worker, NODE_ENV: nodeEnv }).storage).toBeUndefined();
    },
  );
  it('parses STORAGE_* for the worker', () => {
    const storage = loadApiConfig({
      ...worker,
      STORAGE_ENDPOINT: 'http://minio:9000',
      STORAGE_PUBLIC_ENDPOINT: 'http://minio:9000',
      STORAGE_BUCKET: 'spamkt-test',
      STORAGE_ACCESS_KEY_ID: 'test-key',
      STORAGE_SECRET_ACCESS_KEY: 'test-secret-value',
    }).storage;
    expect(storage?.bucket).toBe('spamkt-test');
  });
});
