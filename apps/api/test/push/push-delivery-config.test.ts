// S3-15c (US-PUSH-05, US-PUSH-07; brainstorm §3.4; WSM lesson 11): the PUSH_* kill switch and storm
// limits. Unset or empty = default, checked explicitly ('0' really is 0 for the cap); anything else
// strict, every bad variable in one ConfigError naming variables and fixed reasons, never values.
import { LOG_CONFIG_REASONS } from '@spamkt/logger';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadApiConfig } from '../../src/platform/config/config.module.js';
import {
  loadPushDeliveryConfig,
  PUSH_DELIVERY_DEFAULTS,
} from '../../src/platform/config/push-delivery.js';

const DEFAULTS = { enabled: true, userCap: 10, userWindowS: 240, cooldownS: 60 };
const NAMES = ['PUSH_ENABLED', 'PUSH_USER_CAP', 'PUSH_USER_WINDOW_S', 'PUSH_COOLDOWN_S'] as const;

function refusal(env: Record<string, string>): ConfigError {
  try {
    loadPushDeliveryConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error('expected a ConfigError');
}

describe('loadPushDeliveryConfig', () => {
  it('defaults when unset or empty', () => {
    expect(PUSH_DELIVERY_DEFAULTS).toEqual(DEFAULTS);
    expect(loadPushDeliveryConfig({})).toEqual(DEFAULTS);
    expect(loadPushDeliveryConfig(Object.fromEntries(NAMES.map((n) => [n, ''])))).toEqual(DEFAULTS);
    expect(Object.isFrozen(loadPushDeliveryConfig({}))).toBe(true);
  });
  it.each([
    [{ PUSH_USER_CAP: '0' }, { userCap: 0 }],
    [{ PUSH_USER_CAP: '100' }, { userCap: 100 }],
    [{ PUSH_ENABLED: '0' }, { enabled: false }],
    [{ PUSH_ENABLED: '1' }, { enabled: true }],
    [
      { PUSH_USER_WINDOW_S: '1', PUSH_COOLDOWN_S: '3600' },
      { userWindowS: 1, cooldownS: 3600 },
    ],
  ])('reads %j', (env, expected) => {
    expect(loadPushDeliveryConfig(env)).toEqual({ ...DEFAULTS, ...expected });
  });
  it.each([
    ...['abc', ' 5', '5.0', '-1', '101', '5 ', '1e1'].map((v) => ['PUSH_USER_CAP', v] as const),
    ...['0', '3601', 'abc', ' 5', '5.0', '-1'].flatMap((v) =>
      (['PUSH_USER_WINDOW_S', 'PUSH_COOLDOWN_S'] as const).map((n) => [n, v] as const),
    ),
    ...['true', 'false', '2', ' 1', 'abc'].map((v) => ['PUSH_ENABLED', v] as const),
  ])('refuses %s=%j without echoing it', (name, value) => {
    const error = refusal({ [name]: value });
    expect(error.invalid).toEqual([name]);
    expect(error.missing).toEqual([]);
    expect(LOG_CONFIG_REASONS).toContain(error.reasons[name]);
    expect(error.message).toContain(name);
    const bare = error.message.replace(String(error.reasons[name]), '');
    if (value.trim() !== '') expect(bare).not.toContain(value);
  });
  it('uses the documented reasons', () => {
    const error = refusal({
      PUSH_ENABLED: 'yes',
      PUSH_USER_CAP: 'x',
      PUSH_USER_WINDOW_S: 'x',
      PUSH_COOLDOWN_S: 'x',
    });
    expect(error.invalid).toEqual([...NAMES]);
    expect(error.reasons).toEqual({
      PUSH_ENABLED: 'must be 0 or 1',
      PUSH_USER_CAP: 'must be a whole number from 0 to its documented maximum',
      PUSH_USER_WINDOW_S: 'must be a whole number from 1 to its documented maximum',
      PUSH_COOLDOWN_S: 'must be a whole number from 1 to its documented maximum',
    });
  });
  it('lists two bad variables in one error', () => {
    const error = refusal({ PUSH_USER_CAP: '-1', PUSH_COOLDOWN_S: '0' });
    expect(error.invalid).toEqual(['PUSH_USER_CAP', 'PUSH_COOLDOWN_S']);
  });
});

describe('loadApiConfig pushDelivery', () => {
  const env = {
    NODE_ENV: 'test',
    DB_PASSWORD: 'test-only',
    DB_HOST: 'postgres',
    DB_PORT: '5432',
    DB_NAME: 'spamkt',
    DB_RELAY_USER: 'spa_relay',
    DB_RELAY_PASSWORD: 'test-relay-only',
  };
  it.each(['api', 'worker'])('loads defaults and overrides for %s', (role) => {
    expect(loadApiConfig({ ...env, APP_ROLE: role }).pushDelivery).toEqual(DEFAULTS);
    expect(
      loadApiConfig({ ...env, APP_ROLE: role, PUSH_ENABLED: '0', PUSH_USER_CAP: '0' }).pushDelivery,
    ).toEqual({ ...DEFAULTS, enabled: false, userCap: 0 });
  });
  it('reports a bad PUSH_* variable with the other configuration errors', () => {
    try {
      loadApiConfig({ ...env, APP_ROLE: 'worker', PUSH_USER_CAP: '101', LOG_LEVEL: 'loud' });
      throw new Error('expected a ConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const e = error as ConfigError;
      expect(e.invalid).toEqual(expect.arrayContaining(['PUSH_USER_CAP', 'LOG_LEVEL']));
      expect(e.reasons.PUSH_USER_CAP).toBe(
        'must be a whole number from 0 to its documented maximum',
      );
      expect(e.message).not.toContain('101');
    }
  });
});
