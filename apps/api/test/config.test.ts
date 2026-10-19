// Runtime configuration: pure parsing over injected Env objects (process.env is never mutated), the
// Nest provider, and the ESLint rule that only platform/config reads process.env.
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import {
  API_CONFIG,
  type ApiConfig,
  ApiConfigModule,
  ConfigError,
  type Env,
  InjectApiConfig,
  loadApiConfig,
} from '../src/platform/config/config.module.js';
import {
  DatabaseConfigError,
  loadAppDatabaseConfig,
  loadMigratorDatabaseConfig,
} from '../src/platform/config/database.js';

const SECRET = 'sentinel-Secret-9f3b';
const production: Env = {
  NODE_ENV: 'production',
  DB_HOST: 'db.internal',
  DB_PORT: '6432',
  DB_NAME: 'spamkt',
  DB_USER: 'spa_app',
  DB_PASSWORD: SECRET,
};

function configError(env: Env): ConfigError {
  try {
    loadApiConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).not.toContain(SECRET);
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
    expect(configError({ ...env, DB_PASSWORD: SECRET }).missing).toEqual(['DB_HOST', 'DB_NAME']);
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
    const env = { NODE_ENV: 'production', DB_HOST: 'db', DB_NAME: 'spamkt', DB_PASSWORD: SECRET };
    expect(shape(loadApiConfig(env)).database).toEqual({
      host: 'db',
      port: 5432,
      database: 'spamkt',
      user: 'spa_app',
    });
  });

  it('requires the DB location and password in production and lists them all', () => {
    const error = configError({ NODE_ENV: 'production' });
    expect(error.missing).toEqual(['DB_HOST', 'DB_NAME', 'DB_PASSWORD']);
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
