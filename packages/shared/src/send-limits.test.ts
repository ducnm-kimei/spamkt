import { describe, expect, it } from 'vitest';
import { UNFRIENDED_LIMIT } from './campaign-rules.ts';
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

  it('leaves the unfriended campaign quota unchanged (Q-49 (b))', () => {
    expect(UNFRIENDED_LIMIT).toEqual({ perHour: 150, perDay: 100_000 });
  });
});
