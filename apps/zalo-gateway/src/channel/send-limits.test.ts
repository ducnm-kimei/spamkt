import { describe, expect, it } from 'vitest';
import {
  bulkCeiling,
  createSendWindows,
  DEFAULT_SEND_LIMITS,
  MAX_TIMER_MS,
  quotaLists,
  resolveSendLimits,
  systemClock,
  type QuotaSnapshot,
  type SendClock,
} from './send-limits.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Wall clock at the test start; the monotonic clock starts at 0 like a fresh process. */
const START = Date.UTC(2026, 9, 20, 2, 0, 0);
/** Default gap with zero jitter. */
const GAP = DEFAULT_SEND_LIMITS.minGapMs;
const JITTER = DEFAULT_SEND_LIMITS.jitterMs;

/** Monotonic `mono` and wall `wall` move together unless a test steps the wall clock alone. */
interface FakeClock {
  mono: number;
  wall: number;
  clock: SendClock;
  tick(ms: number): void;
}

function fakeClock(mono = 0, wall = START): FakeClock {
  const c: FakeClock = {
    mono,
    wall,
    clock: { now: () => c.mono, wall: () => c.wall },
    tick(ms: number) {
      c.mono += ms;
      c.wall += ms;
    },
  };
  return c;
}

const windows = (overrides = {}, initial?: QuotaSnapshot, c = fakeClock(), random = 0) => ({
  w: createSendWindows(resolveSendLimits(overrides), initial, c.clock, random),
  c,
});

/** Starts and ends `n` calls of `kind`, `every` ms apart (end straight after start, no jitter). */
const calls = (
  { w, c }: ReturnType<typeof windows>,
  kind: 'send' | 'bulk' | 'lookup',
  n: number,
  every = 10_000,
) => {
  for (let i = 0; i < n; i++) {
    if (i > 0) c.tick(every);
    w.start(kind);
    w.ended(0);
  }
};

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
    { sendTimeoutMs: 1 },
    { sendTimeoutMs: 29_999 },
    { sendsPerHour: 1_000_000, sendsPerDay: 1_000_000, minGapMs: 1 },
  ])('refuses %o: an override may only tighten ADR 0001 until Q-01', (limits) => {
    expect(() => resolveSendLimits(limits)).toThrow(/only be tightened/);
  });

  it.each([{ sendPerHour: 5 }, { sendsPerHr: 5 }, { maxWait: 1 }])(
    'refuses an unknown key %o instead of keeping the default',
    (limits) => {
      expect(() => resolveSendLimits(limits as never)).toThrow(/unknown send limit/);
    },
  );

  it('accepts tighter values on every side', () => {
    const tight = { sendsPerHour: 2, sendsPerDay: 2, lookupsPerHour: 1, minGapMs: 60_000 };
    expect(
      resolveSendLimits({ ...tight, jitterMs: 9_000, sendTimeoutMs: 31_000, maxWaitMs: 200_000 }),
    ).toMatchObject(tight);
  });

  it.each([{ sendsPerHour: 1 }, { sendsPerDay: 1 }, { sendsPerHour: 1, sendsPerDay: 1 }])(
    'refuses %o: the campaign share would round down to 0 and retry forever',
    (limits) => {
      expect(() => resolveSendLimits(limits)).toThrow(/at least 1 slot/);
    },
  );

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
    expect(bulkCeiling(2)).toBe(1);
    expect(bulkCeiling(3)).toBe(2);
  });

  it('names every snapshot list a call counts in (a bulk call is also a send)', () => {
    expect(quotaLists('send')).toEqual(['sends']);
    expect(quotaLists('bulk')).toEqual(['sends', 'bulk']);
    expect(quotaLists('lookup')).toEqual(['lookups']);
  });
});

describe('createSendWindows', () => {
  it('lets the first call start at once and spaces the next by minGap + jitter', () => {
    const { w, c } = windows();
    expect(w.wait('send')).toBe(0);
    w.start('send');
    c.tick(1_000);
    w.ended(0.5);
    for (const kind of ['send', 'lookup', 'bulk'] as const) expect(w.wait(kind)).toBe(7_500);
  });

  it('holds the 21st send of the hour until the oldest start leaves the window', () => {
    const ctx = windows();
    calls(ctx, 'send', 20, 1_000);
    ctx.c.tick(10_500);
    expect(ctx.w.wait('send')).toBe(HOUR - 29_500);
    // Lookups have their own window and only share the gap.
    expect(ctx.w.wait('lookup')).toBe(0);
  });

  it('enforces the day ceiling across hours', () => {
    const ctx = windows({ sendsPerDay: 3 });
    calls(ctx, 'send', 3, 5 * HOUR);
    ctx.c.tick(HOUR);
    expect(ctx.w.wait('send')).toBe(DAY - 11 * HOUR);
  });

  it('allows 10 lookups an hour', () => {
    const ctx = windows();
    calls(ctx, 'lookup', 10, 1);
    ctx.c.tick(GAP);
    expect(ctx.w.wait('lookup')).toBe(HOUR - 9 - GAP);
    expect(ctx.w.wait('send')).toBe(0);
  });

  describe('a call in flight (no two overlapping calls)', () => {
    it('never answers 0 between start and ended, for any kind', () => {
      const { w, c } = windows();
      w.start('send');
      c.tick(HOUR);
      for (const kind of ['send', 'bulk', 'lookup'] as const) {
        expect(w.wait(kind)).toBeGreaterThanOrEqual(GAP);
      }
      w.ended(0);
      expect(w.wait('lookup')).toBe(GAP);
    });

    it('counts the gap from the first good reading when the end could not be read', () => {
      const c = fakeClock();
      const { w } = windows({}, undefined, c);
      w.start('send');
      c.tick(20_000);
      c.clock.now = () => Number.NaN;
      expect(() => w.ended(0)).not.toThrow();
      expect(() => w.wait('send')).toThrow(RangeError);
      c.clock.now = () => c.mono;
      c.tick(1_000);
      // Conservative: the longest jitter, counted from the reading after the end.
      expect(w.wait('send')).toBe(GAP + JITTER - 1);
    });
  });

  describe('headroom for staff replies (owner, #63 3a)', () => {
    it('stops bulk at 14 an hour while manual sends may still use the rest', () => {
      const ctx = windows();
      calls(ctx, 'bulk', 14);
      ctx.c.tick(70_000);
      expect(ctx.w.wait('bulk')).toBe(HOUR - 200_000);
      expect(ctx.w.wait('send')).toBe(0);
      calls(ctx, 'send', 6);
      ctx.c.tick(10_000);
      // The 20th send closed the shared window for both.
      expect(ctx.w.wait('send')).toBe(HOUR - 260_000);
      expect(ctx.w.snapshot().sends).toHaveLength(20);
      expect(ctx.w.snapshot().bulk).toHaveLength(14);
    });

    it('stops bulk at 105 a day', () => {
      const ctx = windows();
      calls(ctx, 'bulk', 105, 10 * 60_000);
      ctx.c.tick(10 * 60_000);
      expect(ctx.w.wait('bulk')).toBe(DAY - 105 * 10 * 60_000);
      expect(ctx.w.wait('send')).toBe(0);
    });

    it('counts manual sends against bulk only through the shared window', () => {
      const ctx = windows();
      calls(ctx, 'send', 19, GAP);
      ctx.c.tick(GAP);
      expect(ctx.w.wait('bulk')).toBe(0);
      calls(ctx, 'bulk', 1);
      ctx.c.tick(GAP);
      expect(ctx.w.wait('bulk')).toBe(HOUR - 20 * GAP);
    });

    it('lets bulk start with the smallest allowed share (sendsPerHour: 2 → 1)', () => {
      const ctx = windows({ sendsPerHour: 2 });
      expect(ctx.w.wait('bulk')).toBe(0);
      calls(ctx, 'bulk', 1);
      ctx.c.tick(GAP);
      expect(ctx.w.wait('bulk')).toBe(HOUR - GAP);
      expect(ctx.w.wait('send')).toBe(0);
    });
  });

  describe('monotonic clock: wall-clock steps change nothing', () => {
    it('keeps counting real starts when the wall clock jumps 2 days ahead and back', () => {
      const ctx = windows();
      calls(ctx, 'send', 20, GAP);
      ctx.c.wall += 2 * DAY;
      ctx.c.tick(GAP);
      expect(ctx.w.wait('send')).toBe(HOUR - 20 * GAP);
      ctx.c.wall -= 2 * DAY;
      expect(ctx.w.wait('send')).toBe(HOUR - 20 * GAP);
    });

    it('does not stall the lane when a call ends during a forward wall-clock jump', () => {
      const { w, c } = windows();
      w.start('send');
      c.wall += 2 * DAY;
      c.tick(1_000);
      w.ended(0);
      c.tick(GAP);
      expect(w.wait('send')).toBe(0);
    });

    it('never lets a backward monotonic reading move the windows back', () => {
      const { w, c } = windows();
      calls({ w, c }, 'send', 20, 1);
      c.mono -= HOUR;
      expect(w.wait('send')).toBe(HOUR - 19);
      expect(w.snapshot().sends).toHaveLength(20);
    });

    it('uses performance.now and Date.now by default', () => {
      expect(Math.abs(systemClock.now() - performance.now())).toBeLessThan(1_000);
      expect(Math.abs(systemClock.wall() - Date.now())).toBeLessThan(1_000);
    });
  });

  describe('snapshots are wall-clock and survive a restart', () => {
    it('converts monotonic starts to wall time, rounded up', () => {
      const c = fakeClock(1234.4);
      const { w } = windows({}, undefined, c);
      w.start('bulk');
      w.ended(0);
      c.tick(1_000);
      w.start('lookup');
      expect(w.snapshot()).toEqual({ sends: [START], bulk: [START], lookups: [START + 1_000] });
    });

    it('restores, sorts and prunes a snapshot into a fresh monotonic clock', () => {
      const old = START - 25 * HOUR;
      const sends = [START - 10, START - 30, old];
      const { w, c } = windows({}, { sends, lookups: [START - 2 * HOUR, START - 20] });
      expect(w.snapshot()).toEqual({
        sends: [START - 30, START - 10],
        bulk: [],
        lookups: [START - 20],
      });
      c.tick(HOUR - 30);
      expect(w.snapshot()).toEqual({
        sends: [START - 30, START - 10],
        bulk: [],
        lookups: [START - 20],
      });
    });

    it('round-trips through a restart: the 21st send still waits for the oldest slot', () => {
      const first = windows();
      calls(first, 'send', 20, GAP);
      const saved = JSON.parse(JSON.stringify(first.w.snapshot())) as QuotaSnapshot;
      // New process: monotonic restarts near 0, wall clock went on 10 minutes.
      const c = fakeClock(7, START + 19 * GAP + 10 * 60_000);
      const { w } = windows({}, saved, c);
      expect(w.wait('send')).toBe(HOUR - 10 * 60_000 - 19 * GAP);
    });

    it('counts a restored time from the future as now (wall clock stepped back)', () => {
      const sends = Array.from({ length: 20 }, () => START + HOUR);
      const { w, c } = windows({}, { sends, lookups: [] });
      expect(w.snapshot().sends).toEqual(Array.from({ length: 20 }, () => START));
      c.tick(40_000);
      expect(w.wait('send')).toBe(HOUR - 40_000);
    });

    it('drops malformed entries instead of throwing (no restart loop)', () => {
      const bad = {
        sends: [START - 10, Number.NaN, null, '5', 1.5, START - 20],
        bulk: 'oops',
        lookups: [Infinity, -Infinity, {}],
      } as unknown as QuotaSnapshot;
      const { w } = windows({}, bad);
      expect(w.snapshot()).toEqual({ sends: [START - 20, START - 10], bulk: [], lookups: [] });
      expect(() => windows({}, { sends: null, lookups: undefined } as never)).not.toThrow();
    });

    it('accepts a snapshot without a bulk list', () => {
      const { w } = windows({}, { sends: [START - 10], lookups: [] });
      expect(w.snapshot().bulk).toEqual([]);
    });
  });

  describe('runtime inputs never poison the windows', () => {
    it.each([Number.NaN, Number.POSITIVE_INFINITY])(
      'refuses clock reading %s without a change',
      (bad) => {
        const { w, c } = windows();
        c.clock.now = () => bad;
        expect(() => w.wait('send')).toThrow(RangeError);
        expect(() => w.start('send')).toThrow(RangeError);
        expect(() => createSendWindows(resolveSendLimits(), undefined, c.clock, 0)).toThrow(
          RangeError,
        );
        c.clock.now = () => c.mono;
        expect(w.wait('send')).toBe(0);
        expect(w.snapshot().sends).toEqual([]);
      },
    );

    it('refuses a broken wall clock at construction and in snapshot', () => {
      const { w, c } = windows();
      c.clock.wall = () => Number.NaN;
      expect(() => w.snapshot()).toThrow(RangeError);
      expect(() => createSendWindows(resolveSendLimits(), undefined, c.clock, 0)).toThrow(
        RangeError,
      );
    });

    it.each([Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY])(
      'takes the longest jitter for random %s instead of throwing',
      (bad) => {
        const { w } = windows();
        w.start('send');
        w.ended(bad);
        expect(w.wait('send')).toBe(GAP + JITTER - 1);
        const restarted = windows({}, { sends: [START], lookups: [] }, fakeClock(), bad);
        expect(restarted.w.wait('send')).toBe(GAP + JITTER - 1);
      },
    );

    it('clamps random into [0, 1)', () => {
      const { w } = windows();
      w.ended(7);
      expect(w.wait('send')).toBe(GAP + JITTER - 1);
      w.ended(-3);
      expect(w.wait('send')).toBe(GAP);
    });
  });

  describe('first gap after a restart', () => {
    it('counts from the restart when the last call may have just ended', () => {
      // Started 1 s before the restart: it may have run until the restart itself.
      expect(windows({}, { sends: [START - 1_000], lookups: [] }).w.wait('send')).toBe(GAP);
      // Started 40 s before: it ended within its 30 s timeout, so the gap runs from there.
      expect(windows({}, { sends: [], lookups: [START - 40_000] }).w.wait('send')).toBe(0);
      expect(windows({}, { sends: [], lookups: [START - 32_000] }).w.wait('send')).toBe(
        -2_000 + GAP,
      );
    });

    it.each([
      { random: 0.5, jitter: 2_500 },
      { random: 0.9999, jitter: 4_999 },
    ])('adds jitter (random=$random → +$jitter ms)', ({ random, jitter }) => {
      const { w } = windows({}, { sends: [START - 1_000], lookups: [] }, fakeClock(), random);
      expect(w.wait('send')).toBe(GAP + jitter);
    });

    it('always fits in maxWaitMs, even straight after a call that started at the restart', () => {
      const limits = resolveSendLimits();
      const c = fakeClock(0, START + 29_999);
      const w = createSendWindows(limits, { sends: [START], lookups: [] }, c.clock, 0.9999);
      expect(w.wait('send')).toBeLessThanOrEqual(limits.maxWaitMs);
    });
  });

  it('handles a very large snapshot without spreading it into Math.max', () => {
    const sends = Array.from({ length: 200_000 }, (_, i) => START - DAY + 1 + (i % 1_000));
    const { w } = windows({}, { sends, lookups: [] });
    // The 150th newest start (START - DAY + 1_000) frees the next slot a day later.
    expect(w.wait('send')).toBe(1_000);
  });
});
