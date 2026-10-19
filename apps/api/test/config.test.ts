// Runtime configuration: pure parsing over injected Env objects (process.env is never mutated), the
// Nest provider, and the rule that only platform/config reads process.env.
import { readFileSync, globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import {
  API_CONFIG,
  ApiConfigModule,
  InjectApiConfig,
} from '../src/platform/config/config.module.js';
import {
  DatabaseConfigError,
  loadAppDatabaseConfig,
  loadMigratorDatabaseConfig,
} from '../src/platform/config/database.js';
import {
  type ApiConfig,
  ConfigError,
  type Env,
  loadApiConfig,
} from '../src/platform/config/environment.js';

const SECRET = 'sentinel-Secret-9f3b';
const production: Env = {
  NODE_ENV: 'production',
  PORT: '3000',
  LOG_LEVEL: 'warn',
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

describe('loadApiConfig', () => {
  it.each(['development', 'test'])('applies dev defaults only for NODE_ENV=%s', (nodeEnv) => {
    expect(loadApiConfig({ NODE_ENV: nodeEnv, DB_PASSWORD: SECRET, PORT: '' })).toEqual({
      nodeEnv,
      port: 3000,
      logLevel: 'info',
      database: {
        host: 'postgres',
        port: 5432,
        database: 'spamkt',
        user: 'spa_app',
        password: SECRET,
      },
    });
  });

  it.each([{}, { NODE_ENV: '' }])('treats unset or empty NODE_ENV as production (%j)', (env) => {
    expect(configError({ ...env, DB_PASSWORD: SECRET }).missing).toEqual(['DB_HOST', 'DB_NAME']);
    expect(loadApiConfig({ ...production, ...env }).nodeEnv).toBe('production');
  });

  it('never defaults the database password', () => {
    const error = configError({ NODE_ENV: 'development' });
    expect(error.missing).toEqual(['DB_PASSWORD']);
    expect(error.invalid).toEqual([]);
  });

  it('reads an explicitly injected environment', () => {
    expect(loadApiConfig(production)).toEqual({
      nodeEnv: 'production',
      port: 3000,
      logLevel: 'warn',
      database: {
        host: 'db.internal',
        port: 6432,
        database: 'spamkt',
        user: 'spa_app',
        password: SECRET,
      },
    });
  });

  it('starts in production with only the DB location and password (runtime image)', () => {
    const env = { NODE_ENV: 'production', DB_HOST: 'db', DB_NAME: 'spamkt', DB_PASSWORD: SECRET };
    expect(loadApiConfig(env)).toMatchObject({
      port: 3000,
      logLevel: 'info',
      database: { host: 'db', port: 5432, database: 'spamkt', user: 'spa_app' },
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

  it('redacts the password from JSON and util.inspect but keeps it usable', () => {
    const config = loadApiConfig(production);
    expect(JSON.stringify(config)).not.toContain(SECRET);
    expect(JSON.stringify(config)).toContain('"password":"[redacted]"');
    expect(inspect(config, { depth: 10, showHidden: false })).not.toContain(SECRET);
    expect(config.database.password).toBe(SECRET);
  });

  it.each([
    ['PORT', 'abc'],
    ['PORT', '0'],
    ['PORT', '65536'],
    ['PORT', '3000abc'],
    ['PORT', '1e3'],
    ['PORT', ' 3000'],
    ['DB_PORT', 'x'],
    ['DB_PORT', '70000'],
    ['DB_PORT', '5432abc'],
    ['DB_PORT', '1e3'],
    ['LOG_LEVEL', 'verbose'],
    ['DB_USER', 'postgres'],
    ['DB_USER', 'spa_migrator'],
  ])('rejects %s=%j and names it without its value', (name, value) => {
    const error = configError({ ...production, [name]: value });
    expect(error.invalid).toEqual([name]);
    expect(error.message).toContain(name);
    if (value.trim().length > 2) expect(error.message).not.toContain(value.trim());
  });

  it('names a malformed secret but never echoes it', () => {
    const error = configError({ ...production, DB_PORT: SECRET, LOG_LEVEL: SECRET });
    expect([...error.invalid].sort()).toEqual(['DB_PORT', 'LOG_LEVEL']);
    expect(JSON.stringify(error)).not.toContain(SECRET);
  });

  it('keeps password whitespace verbatim', () => {
    expect(loadApiConfig({ ...production, DB_PASSWORD: '  p a s s  ' }).database.password).toBe(
      '  p a s s  ',
    );
  });

  it('never needs or exposes migrator credentials', () => {
    const config = loadApiConfig({
      ...production,
      DB_MIGRATOR_USER: 'spa_migrator',
      DB_MIGRATOR_PASSWORD: 'migrator-sentinel',
    });
    expect(JSON.stringify(config)).not.toMatch(/migrator/);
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
  it('provides the validated configuration, frozen, to any provider', async () => {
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
      expect(provided).toEqual(config);
      expect(Object.isFrozen(provided) && Object.isFrozen(provided.database)).toBe(true);
      expect(JSON.stringify(provided)).not.toContain(SECRET);
    } finally {
      await app.close();
    }
  });
});

describe('process.env access', () => {
  it('happens only in platform/config', () => {
    const src = fileURLToPath(new URL('../src/', import.meta.url));
    const offenders = globSync('**/*.ts', { cwd: src }).filter(
      (file) =>
        !file.startsWith('platform/config/') &&
        /process\.env\b/.test(readFileSync(`${src}${file}`, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
