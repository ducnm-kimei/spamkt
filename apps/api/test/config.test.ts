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
import { afterAll, describe, expect, it } from 'vitest';
import {
  API_CONFIG,
  type ApiConfig,
  ApiConfigModule,
  ConfigError,
  type Env,
  InjectApiConfig,
  loadApiConfig,
} from '../src/platform/config/config.module.js';
import { DEV_MASTER_KEY } from '../src/platform/config/crypto.js';
import { keyCheckValue } from '../src/platform/crypto/key-provider.js';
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
const KEY_SOURCES = ['CRYPTO_MASTER_KEY', 'CRYPTO_MASTER_KEY_FILE'];
const production: Env = {
  NODE_ENV: 'production',
  DB_HOST: 'db.internal',
  DB_PORT: '6432',
  DB_NAME: 'spamkt',
  DB_USER: 'spa_app',
  DB_PASSWORD: SECRET,
  CRYPTO_MASTER_KEY: KEY,
  CRYPTO_MASTER_KEY_VERSION: '1',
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
      database: { host: 'postgres', port: 5432, database: 'spamkt', user: 'spa_app' },
      password: SECRET,
    });
  });

  it.each([{}, { NODE_ENV: '' }])('treats unset or empty NODE_ENV as production (%j)', (env) => {
    expect(configError({ ...env, DB_PASSWORD: SECRET }).missing).toEqual([
      'DB_HOST',
      'DB_NAME',
      'CRYPTO_MASTER_KEY_VERSION',
      ...KEY_SOURCES,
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
      database: { host: 'db.internal', port: 6432, database: 'spamkt', user: 'spa_app' },
      password: SECRET,
    });
  });

  it('starts in production with only the DB location and password (runtime image)', () => {
    const env = {
      NODE_ENV: 'production',
      DB_HOST: 'db',
      DB_NAME: 'spamkt',
      DB_PASSWORD: SECRET,
      CRYPTO_MASTER_KEY: KEY,
      CRYPTO_MASTER_KEY_VERSION: '1',
    };
    expect(shape(loadApiConfig(env)).database).toEqual({
      host: 'db',
      port: 5432,
      database: 'spamkt',
      user: 'spa_app',
    });
  });

  it('requires the DB location and password in production and lists them all', () => {
    const error = configError({ NODE_ENV: 'production' });
    expect(error.missing).toEqual([
      'DB_HOST',
      'DB_NAME',
      'DB_PASSWORD',
      'CRYPTO_MASTER_KEY_VERSION',
      ...KEY_SOURCES,
    ]);
    expect(error.missingOneOf).toEqual([KEY_SOURCES]);
    expect(error.message).toMatch(/missing .*DB_PASSWORD/);
  });

  it('reports only NODE_ENV when it is invalid', () => {
    const error = configError({ NODE_ENV: 'staging' });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: [],
      invalid: ['NODE_ENV'],
    });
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
  const dir = mkdtempSync(join(tmpdir(), 'spamkt-key-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, content: string) => {
    const path = join(dir, name);
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  };
  const fromFile = (path: string): Env => ({
    ...production,
    CRYPTO_MASTER_KEY: '',
    CRYPTO_MASTER_KEY_FILE: path,
  });
  const keyOf = (config: ApiConfig) => config.crypto.masterKey().toString();
  /** The canonical text with its last data character bumped: same bytes for Node, other text. */
  const alias = `${KEY.slice(0, 42)}${String.fromCharCode(KEY.charCodeAt(42) + 1)}=`;

  it('reads a base64 key from the environment with its version', () => {
    const config = loadApiConfig(production);
    expect({ key: keyOf(config), version: config.crypto.masterKeyVersion }).toEqual({
      key: KEY_TEXT,
      version: 1,
    });
  });

  it('reads a secret file (trailing newline allowed) and an explicit version', () => {
    const env = { ...fromFile(file('key', `${KEY}\n`)), CRYPTO_MASTER_KEY_VERSION: '4294967295' };
    const config = loadApiConfig(env);
    expect({ key: keyOf(config), version: config.crypto.masterKeyVersion }).toEqual({
      key: KEY_TEXT,
      version: 4_294_967_295,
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
      const env = { ...production, ...nodeEnv, CRYPTO_MASTER_KEY: undefined };
      const error = configError(env);
      expect({ missing: error.missing, oneOf: error.missingOneOf }).toEqual({
        missing: KEY_SOURCES,
        oneOf: [KEY_SOURCES],
      });
      // The group is named once in the message, not also as plain missing variables.
      expect(error.message).toContain('(missing one of CRYPTO_MASTER_KEY, CRYPTO_MASTER_KEY_FILE)');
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
    const dev = { ...production, NODE_ENV: 'development', CRYPTO_MASTER_KEY_VERSION: undefined };
    expect(loadApiConfig(dev).crypto.masterKeyVersion).toBe(1);
  });

  it.each([`${KEY}\n`, `${KEY}\r\n`, ` ${KEY}\t`])(
    'trims surrounding whitespace of the inline key (%j)',
    (value) => {
      expect(keyOf(loadApiConfig({ ...production, CRYPTO_MASTER_KEY: value }))).toBe(KEY_TEXT);
    },
  );

  it('removes the inline key from a scrubbed environment, never from an injected one', () => {
    const env: Record<string, string | undefined> = { ...production, CRYPTO_MASTER_KEY_FILE: '' };
    const config = loadApiConfig(env, { scrubSecrets: true });
    expect(keyOf(config)).toBe(KEY_TEXT);
    expect(env).not.toHaveProperty('CRYPTO_MASTER_KEY');
    expect(env.CRYPTO_MASTER_KEY_FILE).toBe('');
    expect(env.DB_PASSWORD).toBe(SECRET);

    const injected = { ...production };
    loadApiConfig(injected);
    expect(injected.CRYPTO_MASTER_KEY).toBe(KEY);
  });

  it('reuses the first key of a scrubbed environment instead of falling back to the dev key', () => {
    const env: Record<string, string | undefined> = { ...production, NODE_ENV: 'development' };
    const kcv = (config: ApiConfig) => keyCheckValue(config.crypto.masterKey());
    const first = loadApiConfig(env, { scrubSecrets: true });
    expect(env).not.toHaveProperty('CRYPTO_MASTER_KEY');
    const second = loadApiConfig(env, { scrubSecrets: true });
    expect(kcv(second)).toBe(kcv(first));
    expect(kcv(second)).toBe(keyCheckValue(Buffer.from(KEY_TEXT)));
    expect(kcv(second)).not.toBe(keyCheckValue(Buffer.from(DEV_MASTER_KEY, 'base64')));
    // Without the cache this environment now yields the dev key: the cache is what prevents it.
    expect(kcv(loadApiConfig(env))).toBe(keyCheckValue(Buffer.from(DEV_MASTER_KEY, 'base64')));
  });

  it('reuses the production key of a scrubbed process environment on a later load', () => {
    const env: Record<string, string | undefined> = { ...production };
    const first = loadApiConfig(env, { scrubSecrets: true });
    const second = loadApiConfig(env, { scrubSecrets: true });
    expect(second.crypto.masterKey()).toEqual(first.crypto.masterKey());
    expect(second.crypto.masterKeyVersion).toBe(1);
  });

  it('caches a key error of a scrubbed environment too, so a retry never gets the dev key', () => {
    const env: Record<string, string | undefined> = {
      ...production,
      NODE_ENV: 'test',
      CRYPTO_MASTER_KEY: 'not-a-key',
    };
    expect(() => loadApiConfig(env, { scrubSecrets: true })).toThrow(ConfigError);
    expect(env).not.toHaveProperty('CRYPTO_MASTER_KEY');
    expect(() => loadApiConfig(env, { scrubSecrets: true })).toThrow(/invalid CRYPTO_MASTER_KEY/);
  });

  it('does not reuse a development-mode key once the scrubbed environment says production', () => {
    const env: Record<string, string | undefined> = { ...production, NODE_ENV: 'development' };
    loadApiConfig(env, { scrubSecrets: true });
    env.NODE_ENV = 'production';
    expect(() => loadApiConfig(env, { scrubSecrets: true })).toThrow(/missing one of/);
  });

  it.each(['1\r', ' 2\n', '\t3 '])('trims the version %j', (version) => {
    const config = loadApiConfig({ ...production, CRYPTO_MASTER_KEY_VERSION: version });
    expect(config.crypto.masterKeyVersion).toBe(Number(version.trim()));
  });

  it.each([
    ['inline', () => production],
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

  it.each(['production', 'development', 'test'])('refuses both sources (NODE_ENV=%s)', (n) => {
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
    const error = configError({ ...production, CRYPTO_MASTER_KEY: value });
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
      expect(Object.isFrozen(provided.crypto)).toBe(true);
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
