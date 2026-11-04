// Real supervisor child environment, fake Redis connection: no DB, Redis or Zalo access.
import { describe, expect, it, vi } from 'vitest';
import { loadChildConfig } from '../config.js';
import { createGatewayLogger } from '../logger.js';
import * as stream from '../stream.js';
import { childEnv } from '../supervisor/runtime.js';
import { openStore } from './child.js';

describe('production child configuration', () => {
  const env = childEnv({
    NODE_ENV: 'production',
    REDIS_HOST: 'redis.internal',
    REDIS_PORT: '6380',
    REDIS_DB: '1',
    REDIS_PASSWORD: 'redis-secret',
    LOG_LEVEL: 'warn',
    ZALO_STREAM_TRIM_AGE_HOURS: '24',
    ZALO_DEAD_PIN_MAX_HOURS: '48',
    DB_GATEWAY_PASSWORD: 'db-secret',
    CRYPTO_MASTER_KEY_FILE: '/master-key',
  });
  it('validates only child settings without DB or crypto credentials', () => {
    expect(Object.keys(env).some((name) => /^(DB_|CRYPTO_)/.test(name))).toBe(false);
    const config = loadChildConfig(env);
    expect(config).toMatchObject({
      nodeEnv: 'production',
      logLevel: 'warn',
      redis: { host: 'redis.internal', port: 6380, db: 1 },
      streamTrimAgeMs: 24 * 3_600_000,
      deadPinMaxMs: 48 * 3_600_000,
    });
    expect(config.redis.password?.()).toBe('redis-secret');
    expect(config).not.toHaveProperty('db');
    expect(config).not.toHaveProperty('crypto');
    expect(() => loadChildConfig({ ...env, REDIS_HOST: '' })).toThrow('REDIS_HOST');
    expect(() => loadChildConfig({ ...env, ZALO_STREAM_TRIM_AGE_HOURS: '0' })).toThrow(
      'ZALO_STREAM_TRIM_AGE_HOURS',
    );
  });
  it('openStore reaches the fake Redis connection with the production child environment', async () => {
    const quit = vi.fn(async () => 'OK');
    const redis = { quit } as unknown as Awaited<ReturnType<typeof stream.connectRedis>>;
    const connect = vi.spyOn(stream, 'connectRedis').mockResolvedValue(redis);
    try {
      const store = await openStore(env, createGatewayLogger('silent'));
      expect(connect).toHaveBeenCalledWith(
        expect.objectContaining({ host: 'redis.internal', port: 6380, db: 1 }),
        expect.objectContaining({ onError: expect.any(Function) }),
      );
      expect(store.trimAgeMs).toBe(24 * 3_600_000);
      await store.close();
      expect(quit).toHaveBeenCalledTimes(1);
    } finally {
      connect.mockRestore();
    }
  });
});
