import { describe, expect, it } from 'vitest';
import {
  bulkCeiling,
  createSendWindows,
  DEFAULT_SEND_LIMITS,
  MAX_TIMER_MS,
  resolveSendLimits,
  type QuotaSnapshot,
} from './send-limits.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 9, 20, 2, 0, 0);
/** Default gap with zero jitter. */
const GAP = DEFAULT_SEND_LIMITS.minGapMs;

const windows = (overrides = {}, initial?: QuotaSnapshot, at0 = START, random = 0) =>
  createSendWindows(resolveSendLimits(overrides), initial, at0, random);

describe('resolveSendLimits: limits can only be valid, never off', () => {
  it('ships defaults no looser than ADR 0001 (Q-01 still open)', () => {
    expect(DEFAULT_SEND_LIMITS).toMatchObject({
      sendsPerHour: 20,
      lookupsPerHour: 10,
      minGapMs: 5_000,
    });
    expect(DEFAULT_SEND_LIMITS.sendsPerDay).toBeLessThanOrEqual(20 * 24);
    expect(Object.isFrozen(DEFAULT_SEND_LIMITS)).toBe(true);
    expect(resolveSendLimits()).toEqual(DEFAULT_SEND_LIMITS);
  });

  it.each([
    { sendsPerHour: 0 },
    { sendsPerDay: Number.NaN },
    { lookupsPerHour: -1 },
    { sendsPerHour: Number.POSITIVE_INFINITY },
    { minGapMs: 0 },
    { sendTimeoutMs: 0 },
    { jitterMs: 0 },
    { jitterMs: 5_000.5 },
    { jitterMs: -1 },
    { maxWaitMs: -1 },
    { maxWaitMs: 0 },
  ])('refuses %o', (limits) => {
    expect(() => resolveSendLimits(limits)).toThrow(RangeError);
  });

  it.each([
    { sendsPerHour: 21 },
    { sendsPerDay: 151 },
    { lookupsPerHour: 11 },
    { minGapMs: 4_999 },
    { jitterMs: 4_999 },
    { sendsPerHour: 1_000_000, sendsPerDay: 1_000_000, minGapMs: 1 },
  ])('refuses %o: an override may only tighten ADR 0001 until Q-01', (limits) => {
    expect(() => resolveSendLimits(limits)).toThrow(/only be tightened/);
  });

  it('accepts tighter values on every side', () => {
    const tight = { sendsPerHour: 1, sendsPerDay: 1, lookupsPerHour: 1, minGapMs: 60_000 };
    expect(resolveSendLimits({ ...tight, jitterMs: 9_000, maxWaitMs: 200_000 })).toMatchObject(
      tight,
    );
  });

  it.each([{ sendTimeoutMs: 2 ** 31 }, { maxWaitMs: 3_000_000_000 }, { sendTimeoutMs: 1e300 }])(
    'refuses a duration Node would clamp to 1 ms (%o)',
    (limits) => {
      expect(() => resolveSendLimits(limits)).toThrow(RangeError);
    },
  );

  it('accepts durations up to 2^31 - 1 ms', () => {
    const limits = { sendTimeoutMs: MAX_TIMER_MS - 20_000, maxWaitMs: MAX_TIMER_MS };
    expect(resolveSendLimits(limits)).toMatchObject(limits);
  });

  it.each([
    { maxWaitMs: 3_000 },
    { maxWaitMs: 39_999 },
    { sendTimeoutMs: 90_000 },
    { minGapMs: 50_000, jitterMs: 10_001 },
  ])('refuses a maxWaitMs shorter than the first gap after a restart (%o)', (limits) => {
    expect(() => resolveSendLimits(limits)).toThrow(/maxWaitMs/);
  });

  it('keeps the default for an undefined override', () => {
    expect(resolveSendLimits({ sendsPerHour: undefined, maxWaitMs: 40_000 })).toEqual({
      ...DEFAULT_SEND_LIMITS,
      maxWaitMs: 40_000,
    });
  });

  it('gives campaign and reminder traffic 70% of each send window, rounded down', () => {
    expect(bulkCeiling(DEFAULT_SEND_LIMITS.sendsPerHour)).toBe(14);
    expect(bulkCeiling(DEFAULT_SEND_LIMITS.sendsPerDay)).toBe(105);
    expect(bulkCeiling(1)).toBe(0);
    expect(bulkCeiling(3)).toBe(2);
  });
});

describe('createSendWindows', () => {
  it('lets the first call start at once and spaces the next by minGap + jitter', () => {
    const w = windows();
    expect(w.earliest('send', START)).toBe(START);
    w.record('send', START);
    w.ended(START + 1_000, 0.5);
    expect(w.earliest('send', START + 1_000)).toBe(START + 1_000 + 5_000 + 2_500);
    expect(w.earliest('lookup', START + 1_000)).toBe(START + 1_000 + 5_000 + 2_500);
    expect(w.earliest('bulk', START + 1_000)).toBe(START + 1_000 + 5_000 + 2_500);
  });

  it('holds the 21st send of the hour until the oldest start leaves the window', () => {
    const w = windows();
    for (let i = 0; i < 20; i++) w.record('send', START + i * 1_000);
    w.ended(START + 19_500, 0);
    expect(w.earliest('send', START + 30_000)).toBe(START + HOUR);
    // Lookups have their own window and only share the gap.
    expect(w.earliest('lookup', START + 30_000)).toBe(START + 30_000);
  });

  it('enforces the day ceiling across hours', () => {
    const w = windows({ sendsPerDay: 3 });
    for (const h of [0, 5, 10]) w.record('send', START + h * HOUR);
    expect(w.earliest('send', START + 11 * HOUR)).toBe(START + DAY);
  });

  it('allows 10 lookups an hour', () => {
    const w = windows();
    for (let i = 0; i < 10; i++) w.record('lookup', START + i);
    expect(w.earliest('lookup', START + 10)).toBe(START + HOUR);
    expect(w.earliest('send', START + 10)).toBe(START + 10);
  });

  describe('headroom for staff replies (owner, #63 3a)', () => {
    it('stops bulk at 14 an hour while manual sends may still use the rest', () => {
      const w = windows();
      for (let i = 0; i < 14; i++) w.record('bulk', START + i * 10_000);
      const at = START + 200_000;
      expect(w.earliest('bulk', at)).toBe(START + HOUR);
      expect(w.earliest('send', at)).toBe(at);
      for (let i = 0; i < 6; i++) w.record('send', at + i * 10_000);
      // The 20th send closed the shared window for both.
      expect(w.earliest('send', at + 60_000)).toBe(START + HOUR);
      expect(w.snapshot().sends).toHaveLength(20);
      expect(w.snapshot().bulk).toHaveLength(14);
    });

    it('stops bulk at 105 a day', () => {
      const w = windows();
      for (let i = 0; i < 105; i++) w.record('bulk', START + i * 10 * 60_000);
      const at = START + 105 * 10 * 60_000;
      expect(w.earliest('bulk', at)).toBe(START + DAY);
      expect(w.earliest('send', at)).toBe(at);
    });

    it('counts manual sends against bulk only through the shared window', () => {
      const w = windows();
      for (let i = 0; i < 19; i++) w.record('send', START + i);
      expect(w.earliest('bulk', START + 100)).toBe(START + 100);
      w.record('bulk', START + 100);
      expect(w.earliest('bulk', START + 200)).toBe(START + HOUR);
    });

    it('never lets bulk start when its share rounds down to 0', () => {
      const w = windows({ sendsPerHour: 1 });
      expect(w.earliest('bulk', START)).toBe(Number.POSITIVE_INFINITY);
      expect(w.earliest('send', START)).toBe(START);
    });
  });

  it('restores, sorts and prunes a snapshot by its latest start', () => {
    const old = START - 25 * HOUR;
    const sends = [START - 10, START - 30, old];
    const w = windows({}, { sends, lookups: [START - 2 * HOUR, START - 20] });
    expect(w.snapshot()).toEqual({
      sends: [START - 30, START - 10],
      bulk: [],
      lookups: [START - 20],
    });
    w.record('send', START - 20);
    expect(w.snapshot().sends).toEqual([START - 30, START - 20, START - 10]);
  });

  it('counts a restored time from the future as now (clock stepped back)', () => {
    const sends = Array.from({ length: 20 }, () => START + HOUR);
    const w = windows({}, { sends, lookups: [] });
    expect(w.snapshot().sends).toEqual(Array.from({ length: 20 }, () => START));
    expect(w.earliest('send', START + 40_000)).toBe(START + HOUR);
  });

  it('refuses a snapshot with a non-integer time', () => {
    expect(() => windows({}, { sends: [START, Number.NaN], lookups: [] })).toThrow(RangeError);
    expect(() => windows({}, { sends: [], lookups: [1.5] })).toThrow(RangeError);
    expect(() => windows({}, { sends: [], bulk: [Infinity], lookups: [] })).toThrow(RangeError);
  });

  describe('runtime inputs never poison the windows', () => {
    it.each([Number.NaN, Number.POSITIVE_INFINITY, 1.5])('refuses time %s', (bad) => {
      const w = windows();
      expect(() => w.earliest('send', bad)).toThrow(RangeError);
      expect(() => w.record('send', bad)).toThrow(RangeError);
      expect(() => w.ended(bad, 0)).toThrow(RangeError);
      expect(() => createSendWindows(resolveSendLimits(), undefined, bad, 0)).toThrow(RangeError);
      // Nothing was recorded or changed: the next real call is answered normally.
      expect(w.earliest('send', START)).toBe(START);
      expect(w.snapshot().sends).toEqual([]);
    });

    it.each([Number.NaN, Number.NEGATIVE_INFINITY])('refuses random %s', (bad) => {
      const w = windows();
      w.record('send', START);
      w.ended(START, 0);
      expect(() => w.ended(START + 1_000, bad)).toThrow(RangeError);
      expect(() =>
        createSendWindows(resolveSendLimits(), { sends: [START], lookups: [] }, START, bad),
      ).toThrow(RangeError);
      expect(w.earliest('send', START)).toBe(START + GAP);
    });

    it('clamps random into [0, 1)', () => {
      const w = windows();
      w.ended(START, 7);
      expect(w.earliest('send', START)).toBe(START + GAP + DEFAULT_SEND_LIMITS.jitterMs - 1);
      w.ended(START, -3);
      expect(w.earliest('send', START)).toBe(START + GAP);
    });
  });

  describe('earliest is a query (clock jumps)', () => {
    it('keeps every start after a forward-jumped query, so a step back still counts them', () => {
      const w = windows();
      for (let i = 0; i < 20; i++) w.record('send', START + i);
      // NTP or a VM resume moves the clock 2 days ahead for one reading, then back.
      expect(w.earliest('send', START + 2 * DAY)).toBe(START + 2 * DAY);
      expect(w.snapshot().sends).toHaveLength(20);
      expect(w.earliest('send', START + 60_000)).toBe(START + HOUR);
    });

    it('prunes only from the latest recorded start, which never moves back', () => {
      const w = windows();
      w.record('send', START);
      w.record('send', START + DAY + 1);
      expect(w.snapshot().sends).toEqual([START + DAY + 1]);
      w.record('send', START + 10);
      expect(w.snapshot().sends).toEqual([START + 10, START + DAY + 1]);
    });
  });

  describe('first gap after a restart', () => {
    it('counts from the restart when the last call may have just ended', () => {
      // Started 1 s before the restart: it may have run until the restart itself.
      expect(windows({}, { sends: [START - 1_000], lookups: [] }).earliest('send', START)).toBe(
        START + GAP,
      );
      // Started 40 s before: it ended within its 30 s timeout, so the gap runs from there.
      const long = windows({}, { sends: [], lookups: [START - 40_000] });
      expect(long.earliest('send', START)).toBe(START);
      const recent = windows({}, { sends: [], lookups: [START - 32_000] });
      expect(recent.earliest('send', START)).toBe(START - 32_000 + 30_000 + GAP);
    });

    it.each([
      { random: 0.5, jitter: 2_500 },
      { random: 0.9999, jitter: 4_999 },
    ])('adds jitter (random=$random → +$jitter ms)', ({ random, jitter }) => {
      const w = windows({}, { sends: [START - 1_000], lookups: [] }, START, random);
      expect(w.earliest('send', START)).toBe(START + GAP + jitter);
    });

    it('always fits in maxWaitMs, even straight after a call that started at the restart', () => {
      const limits = resolveSendLimits();
      const w = createSendWindows(limits, { sends: [START], lookups: [] }, START + 29_999, 0.9999);
      expect(w.earliest('send', START + 29_999) - (START + 29_999)).toBeLessThanOrEqual(
        limits.maxWaitMs,
      );
    });
  });

  it('handles a very large snapshot without spreading it into Math.max', () => {
    const sends = Array.from({ length: 200_000 }, (_, i) => START - DAY + 1 + (i % 1_000));
    const w = windows({}, { sends, lookups: [] });
    // The 150th newest start (START - DAY + 1_000) frees the next slot a day later.
    expect(w.earliest('send', START)).toBe(START + 1_000);
  });
});
