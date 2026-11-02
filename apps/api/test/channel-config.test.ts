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
    expect(loadApiConfig(env).channel).toEqual({ accountsPerBranch: 1 });
    expect(loadApiConfig({ ...env, CHANNEL_ACCOUNTS_PER_BRANCH: '3' }).channel).toEqual({
      accountsPerBranch: 3,
    });
    expect(() => loadApiConfig({ ...env, CHANNEL_ACCOUNTS_PER_BRANCH: 'abc' })).toThrow(
      ConfigError,
    );
  });
});
