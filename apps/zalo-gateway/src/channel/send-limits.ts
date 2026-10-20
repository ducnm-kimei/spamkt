// Per-account send limits (CLAUDE.md invariant 6, ADR 0001 "Rate limit", zalo-channel skill):
// rolling hour and day ceilings for sends, a smaller share of them for campaign and reminder
// traffic, an hourly ceiling for lookups (zca `findUser`), and a minimum gap plus random jitter
// between provider calls. Pure bookkeeping: no I/O, no timers, no SDK; the caller passes the clock
// and the RNG value. The send queue is the only user.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Node clamps a longer timer delay to 1 ms, so no duration may exceed it. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Conservative defaults: Q-01 is open and the safe rate was never measured (spike item 11). Until
 * the owner answers Q-01 after the PoC, an override may only tighten them (see TIGHTEN_ONLY).
 */
export interface SendLimits {
  /** Every send. Campaign and reminder sends together get 70% of it (bulkCeiling). */
  sendsPerHour: number;
  sendsPerDay: number;
  lookupsPerHour: number;
  /** Minimum gap between the end of one provider call and the start of the next. */
  minGapMs: number;
  /** Extra random gap, uniform in [0, jitterMs), added to every `minGapMs`. */
  jitterMs: number;
  /**
   * Longest total time a command may spend queued (lane order and limits together); one that would
   * exceed it fails `rate_limited` (retryable) without a call. It covers the longest single gap,
   * the first one after a restart (`sendTimeoutMs + minGapMs + jitterMs`), so a burst always fits.
   */
  maxWaitMs: number;
  /** After this a call is reported ambiguous and the lane stalls; the call is never abandoned. */
  sendTimeoutMs: number;
}

export const DEFAULT_SEND_LIMITS: Readonly<SendLimits> = Object.freeze({
  sendsPerHour: 20,
  sendsPerDay: 150,
  lookupsPerHour: 10,
  minGapMs: 5_000,
  jitterMs: 5_000,
  maxWaitMs: 60_000,
  sendTimeoutMs: 30_000,
});

/** Q-01 open (owner, #65): ceilings may only go down, spacing only up. */
const TIGHTEN_ONLY: Partial<Record<keyof SendLimits, 'max' | 'min'>> = {
  sendsPerHour: 'max',
  sendsPerDay: 'max',
  lookupsPerHour: 'max',
  minGapMs: 'min',
  jitterMs: 'min',
};

/**
 * Staff (manual) replies keep reserved headroom (owner, #63 3a): campaign and reminder sends
 * together may use at most 70% of each send window, rounded down (14/hour, 105/day by default).
 */
export const bulkCeiling = (ceiling: number) => Math.floor((ceiling * 7) / 10);

/**
 * Merges overrides (undefined keeps the default) and refuses any value that is not a safe integer
 * in [1, MAX_TIMER_MS], that loosens a default, or that would switch a limit off.
 */
export function resolveSendLimits(overrides: Partial<SendLimits> = {}): SendLimits {
  const limits: SendLimits = { ...DEFAULT_SEND_LIMITS };
  for (const key of Object.keys(limits) as (keyof SendLimits)[]) {
    const value = overrides[key] ?? DEFAULT_SEND_LIMITS[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_MS) {
      throw new RangeError(`send limit ${key} must be an integer in [1, ${MAX_TIMER_MS}]`);
    }
    const bound = TIGHTEN_ONLY[key];
    const fallback = DEFAULT_SEND_LIMITS[key];
    if ((bound === 'max' && value > fallback) || (bound === 'min' && value < fallback)) {
      throw new RangeError(`send limit ${key} may only be tightened until Q-01 is answered`);
    }
    limits[key] = value;
  }
  if (limits.maxWaitMs < limits.sendTimeoutMs + limits.minGapMs + limits.jitterMs) {
    throw new RangeError('send limit maxWaitMs must be >= sendTimeoutMs + minGapMs + jitterMs');
  }
  return limits;
}

/** `send` is a staff (manual) send; `bulk` a campaign or reminder send, which is also a send. */
export type QuotaKind = 'send' | 'bulk' | 'lookup';

/** Wall-clock (epoch ms) start times: every send, the bulk subset of them, lookups. */
export interface QuotaSnapshot {
  sends: number[];
  bulk?: number[];
  lookups: number[];
}

const checkTime = (at: number) => {
  // A NaN or infinite clock reading would poison every later answer: refuse it instead.
  if (!Number.isSafeInteger(at)) throw new RangeError('send window time must be an integer');
  return at;
};

/** Ascending, integer-checked; a restored time in the future counts as now (clock stepped back). */
const restore = (times: number[] | undefined, at: number) =>
  (times ?? []).map((t) => Math.min(checkTime(t), at)).sort((a, b) => a - b);

export interface SendWindows {
  /**
   * Earliest epoch ms a call of `kind` may start, given the gap and every rolling window; Infinity
   * if it may never start (a bulk share rounded down to 0). A query: it changes nothing.
   */
  earliest(kind: QuotaKind, at: number): number;
  /** Counts a provider call that starts at `at`. */
  record(kind: QuotaKind, at: number): void;
  /** Sets the gap after a call that ended at `endAt`; `random` is uniform in [0, 1). */
  ended(endAt: number, random: number): void;
  /** Copy for the supervisor to persist. */
  snapshot(): QuotaSnapshot;
}

/**
 * Rolling windows over call start times. `initial` is a restarted child's snapshot, taken at `at0`.
 * The snapshot keeps start times only, so the end of the previous child's last call is unknown: it
 * ended within `sendTimeoutMs` of its start or, if it outlived that, before this child started (a
 * stall makes the supervisor replace the child). The first gap (with jitter from `random`)
 * therefore counts from `min(at0, lastStart + sendTimeoutMs)`, which covers every call that ended
 * within its timeout; a stalled call that ended between its timeout and the restart is not covered.
 */
export function createSendWindows(
  limits: SendLimits,
  initial: QuotaSnapshot | undefined,
  at0: number,
  random: number,
): SendWindows {
  checkTime(at0);
  const lists = {
    send: restore(initial?.sends, at0),
    bulk: restore(initial?.bulk, at0),
    lookup: restore(initial?.lookups, at0),
  };
  const spans = { send: DAY_MS, bulk: DAY_MS, lookup: HOUR_MS };
  const send: [QuotaKind, number, number][] = [
    ['send', limits.sendsPerHour, HOUR_MS],
    ['send', limits.sendsPerDay, DAY_MS],
  ];
  const ceilings: Record<QuotaKind, [QuotaKind, number, number][]> = {
    send,
    bulk: [
      ...send,
      ['bulk', bulkCeiling(limits.sendsPerHour), HOUR_MS],
      ['bulk', bulkCeiling(limits.sendsPerDay), DAY_MS],
    ],
    lookup: [['lookup', limits.lookupsPerHour, HOUR_MS]],
  };
  const gap = (r: number) => {
    if (!Number.isFinite(r)) throw new RangeError('send window random must be finite');
    const clamped = Math.min(Math.max(r, 0), 1 - Number.EPSILON);
    return limits.minGapMs + Math.floor(clamped * limits.jitterMs);
  };
  // Latest start ever recorded. Pruning follows it only, so it never moves back, and a query's
  // clock reading (which may jump forward and back) never drops a start.
  let horizon = Math.max(...Object.values(lists).map((l) => l.at(-1) ?? -Infinity));
  const prune = () => {
    for (const key of ['send', 'bulk', 'lookup'] as const) {
      const stale = lists[key].findIndex((t) => t > horizon - spans[key]);
      lists[key].splice(0, stale < 0 ? lists[key].length : stale);
    }
  };
  prune();
  let notBefore =
    horizon > -Infinity ? Math.min(at0, horizon + limits.sendTimeoutMs) + gap(random) : 0;

  return {
    earliest(kind, at) {
      checkTime(at);
      let t = Math.max(at, notBefore);
      for (const [list, max, span] of ceilings[kind]) {
        if (max < 1) return Infinity;
        const starts = lists[list];
        // Sorted: count back from the newest start still inside the window.
        let n = 0;
        while (n < starts.length && starts[starts.length - 1 - n]! > at - span) n++;
        // The oldest start still counted against the ceiling frees the next slot when it expires.
        if (n >= max) t = Math.max(t, starts[starts.length - max]! + span);
      }
      return t;
    },
    record(kind, at) {
      checkTime(at);
      for (const key of kind === 'bulk' ? (['send', 'bulk'] as const) : [kind]) {
        const list = lists[key];
        list.push(at);
        if (list.length > 1 && at < list.at(-2)!) list.sort((a, b) => a - b);
      }
      horizon = Math.max(horizon, at);
      prune();
    },
    ended(endAt, r) {
      notBefore = checkTime(endAt) + gap(r);
    },
    snapshot() {
      return { sends: [...lists.send], bulk: [...lists.bulk], lookups: [...lists.lookup] };
    },
  };
}
