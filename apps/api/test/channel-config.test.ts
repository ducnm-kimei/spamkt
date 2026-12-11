// S2-03b: channel limits use strict raw environment values and never echo invalid values.
import { describe, expect, it } from 'vitest';
import { loadChannelConfig } from '../src/platform/config/channel.js';
import { ConfigError, loadApiConfig } from '../src/platform/config/config.module.js';

describe('channel configuration', () => {
  it.each([undefined, '', '3', '20'])('parses %j', (raw) => {
    expect(loadChannelConfig({ CHANNEL_ACCOUNTS_PER_BRANCH: raw }).accountsPerBranch).toBe(
      raw === undefined || raw === '' ? 1 : Number(raw),
    );
  });
  it.each(['0', '21', '1.5', 'abc', ' 2', '-1', '2 ', '001'])(
    'refuses %j without echoing it',
    (raw) => {
      try {
        loadChannelConfig({ CHANNEL_ACCOUNTS_PER_BRANCH: raw });
        throw new Error('expected configuration failure');
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as Error).message).toContain('CHANNEL_ACCOUNTS_PER_BRANCH');
        expect((error as Error).message).not.toContain(raw);
      }
    },
  );
  it.each(['api', 'worker'])('loads channel settings for %s', (role) => {
    const env = {
      NODE_ENV: 'test',
      APP_ROLE: role,
      DB_PASSWORD: 'test-only',
      DB_HOST: 'postgres',
      DB_PORT: '5432',
      DB_NAME: 'spamkt',
      DB_RELAY_USER: 'spa_relay',
      DB_RELAY_PASSWORD: 'test-relay-only',
    };
    expect(loadApiConfig(env).channel).toEqual({
      accountsPerBranch: 1,
      ingest: { maxAttempts: 5, concurrency: 4 },
      profileInlineWaitMs: 1500,
    });
    expect(loadApiConfig({ ...env, CHANNEL_ACCOUNTS_PER_BRANCH: '3' }).channel).toEqual({
      accountsPerBranch: 3,
      ingest: { maxAttempts: 5, concurrency: 4 },
      profileInlineWaitMs: 1500,
    });
    expect(
      loadApiConfig({ ...env, ZALO_PROFILE_INLINE_WAIT_MS: '0' }).channel.profileInlineWaitMs,
    ).toBe(0);
    expect(
      loadApiConfig({ ...env, ZALO_PROFILE_INLINE_WAIT_MS: '2500' }).channel.profileInlineWaitMs,
    ).toBe(2500);
    expect(() => loadApiConfig({ ...env, ZALO_PROFILE_INLINE_WAIT_MS: '-1' })).toThrow(ConfigError);
    expect(() => loadApiConfig({ ...env, CHANNEL_ACCOUNTS_PER_BRANCH: 'abc' })).toThrow(
      ConfigError,
    );
  });
});

describe('core ingest configuration', () => {
  it('defaults optional settings', () => {
    expect(loadChannelConfig({}).ingest).toEqual({ maxAttempts: 5, concurrency: 4 });
    expect(
      loadChannelConfig({ CORE_INGEST_MAX_ATTEMPTS: '', CORE_INGEST_CONCURRENCY: '' }).ingest,
    ).toEqual({ maxAttempts: 5, concurrency: 4 });
  });
  it.each(['CORE_INGEST_MAX_ATTEMPTS', 'CORE_INGEST_CONCURRENCY'] as const)('bounds %s', (name) => {
    const max = name === 'CORE_INGEST_MAX_ATTEMPTS' ? 20 : 16;
    for (const raw of ['1', String(max)]) {
      const config = loadChannelConfig({ [name]: raw }).ingest;
      expect(name === 'CORE_INGEST_MAX_ATTEMPTS' ? config.maxAttempts : config.concurrency).toBe(
        Number(raw),
      );
    }
    for (const raw of ['0', String(max + 1), '1.5', 'secret-value', ' 2', '-1', '2 ', '001']) {
      try {
        loadChannelConfig({ [name]: raw });
        throw new Error('EXPECTED_FAILURE');
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as Error).message).toContain(name);
        expect((error as Error).message).not.toContain(raw);
      }
    }
  });
});

describe('inline Zalo profile wait configuration', () => {
  it.each([
    [undefined, 1500],
    ['', 1500],
    ['0', 0],
    ['1500', 1500],
    ['2500', 2500],
    ['10000', 10000],
  ] as const)('parses %j as %i milliseconds', (raw, expected) => {
    expect(loadChannelConfig({ ZALO_PROFILE_INLINE_WAIT_MS: raw }).profileInlineWaitMs).toBe(
      expected,
    );
  });
  it.each(['-1', '10001', '1.5', 'NaN', 'Infinity', ' 2', '2 ', 'private-value'])(
    'refuses %j without echoing it',
    (raw) => {
      try {
        loadChannelConfig({ ZALO_PROFILE_INLINE_WAIT_MS: raw });
        throw new Error('EXPECTED_FAILURE');
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as Error).message).toContain('ZALO_PROFILE_INLINE_WAIT_MS');
        expect((error as Error).message).not.toContain(raw);
      }
    },
  );
});
