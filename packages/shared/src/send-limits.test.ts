import { describe, expect, it } from 'vitest';
import { CAMPAIGN_SENDS_PER_HOUR, FRIEND_LIMIT, UNFRIENDED_LIMIT } from './campaign-rules.ts';
import { ZALO_SEND_LIMITS } from './send-limits.ts';

describe('ZALO_SEND_LIMITS (A16)', () => {
  it('holds the A16 numbers', () => {
    expect(ZALO_SEND_LIMITS).toEqual({
      minGapMs: 2_000,
      jitterMs: 1_000,
      lookupsPerHour: 30,
      profilesPerHour: 20,
      profileGapMs: 600_000,
      maxCeiling: 1_000,
    });
  });

  it('is frozen', () => {
    expect(Object.isFrozen(ZALO_SEND_LIMITS)).toBe(true);
  });

  it('splits 150 campaign sends an hour: a stranger every 5 minutes, friends the rest', () => {
    expect(CAMPAIGN_SENDS_PER_HOUR).toBe(150);
    expect(UNFRIENDED_LIMIT).toEqual({ perHour: 12, perDay: 100_000, minGapMs: 5 * 60_000 });
    expect(FRIEND_LIMIT).toEqual({ perHour: 138, perDay: 100_000 });
  });
});
