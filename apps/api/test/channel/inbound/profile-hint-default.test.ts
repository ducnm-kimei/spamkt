import { describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import { createProfileHint } from '../../../src/modules/channel/inbound/profile-client.js';
import { loadChannelConfig } from '../../../src/platform/config/channel.js';

describe('inline Zalo profile hint default (S15-27)', () => {
  it('defaults to no inline wait, so ingest never blocks on the gateway', () => {
    expect(loadChannelConfig({}).profileInlineWaitMs).toBe(0);
  });

  it('returns immediately without touching Redis or the database when the wait is 0', async () => {
    const redis = { duplicate: vi.fn(), set: vi.fn() } as unknown as Redis;
    const hint = createProfileHint(redis, loadChannelConfig({}).profileInlineWaitMs);
    const started = Date.now();
    const result = await hint(
      { tenantId: 't', channelAccountId: 'a' } as never,
      { threadType: 'user', origin: 'customer', threadId: 'uid-new' } as never,
    );
    expect(result).toBeNull();
    expect(Date.now() - started).toBeLessThan(100);
    expect(redis.duplicate).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });
});
