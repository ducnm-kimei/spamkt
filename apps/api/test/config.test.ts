// Runtime configuration: pure parsing over injected Env objects (process.env is never mutated), the
// Nest provider, and the rule that only platform/config reads process.env.
import { readFileSync, globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
  it('applies non-secret development defaults', () => {
    expect(loadApiConfig({ DB_PASSWORD: SECRET })).toEqual({
      nodeEnv: 'development',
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
    expect(loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: SECRET, PORT: '' }).port).toBe(3000);
  });

  it('never defaults the database password', () => {
    const error = configError({});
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

  it('requires every variable in production and lists them all', () => {
    const error = configError({ NODE_ENV: 'production' });
    expect([...error.missing].sort()).toEqual(
      ['DB_HOST', 'DB_NAME', 'DB_PASSWORD', 'DB_PORT', 'DB_USER', 'LOG_LEVEL', 'PORT'].sort(),
    );
    expect(error.message).toMatch(/missing .*DB_PASSWORD/);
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
    ['LOG_LEVEL', 'verbose'],
    ['NODE_ENV', 'staging'],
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
