// Per-account send limits (CLAUDE.md invariant 6, ADR 0001 "Rate limit", zalo-channel skill):
// rolling hour and day ceilings for sends, an hourly ceiling for lookups (zca `findUser`), and a
// minimum gap plus random jitter between provider calls. Pure bookkeeping: no I/O, no timers, no
// SDK; the caller passes the clock and the RNG value. The send queue is the only user.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Conservative defaults: Q-01 is open and the safe rate was never measured (spike item 11). The
 * owner tunes them after the PoC; until then they only move down, never up, without a decision.
 */
export interface SendLimits {
  sendsPerHour: number;
  sendsPerDay: number;
  lookupsPerHour: number;
  /** Minimum gap between the end of one provider call and the start of the next. */
  minGapMs: number;
  /** Extra random gap, uniform in [0, jitterMs), added to every `minGapMs`. */
  jitterMs: number;
  /**
   * Longest total time a command may spend queued (lane order and limits together); one that would
   * exceed it fails `rate_limited` (retryable) without a call. At least `minGapMs + jitterMs`, so a
   * short burst always fits.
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

/**
 * Merges overrides (undefined keeps the default) and refuses any value that is not a safe integer,
 * or that would switch a limit off: only the jitter may be 0.
 */
export function resolveSendLimits(overrides: Partial<SendLimits> = {}): SendLimits {
  const limits: SendLimits = { ...DEFAULT_SEND_LIMITS };
  for (const key of Object.keys(limits) as (keyof SendLimits)[]) {
    const value = overrides[key] ?? DEFAULT_SEND_LIMITS[key];
    const min = key === 'jitterMs' ? 0 : 1;
    if (!Number.isSafeInteger(value) || value < min) {
      throw new RangeError(`send limit ${key} must be an integer >= ${min}`);
    }
    limits[key] = value;
  }
  if (limits.maxWaitMs < limits.minGapMs + limits.jitterMs) {
    throw new RangeError('send limit maxWaitMs must be >= minGapMs + jitterMs');
  }
  return limits;
}

export type QuotaKind = 'send' | 'lookup';

/** Wall-clock (epoch ms) start times: sends of the last 24 h, lookups of the last hour. */
export interface QuotaSnapshot {
  sends: number[];
  lookups: number[];
}

/** Ascending, integer-checked; a restored time in the future counts as now (clock stepped back). */
const restore = (times: number[] | undefined, at: number) => {
  if (times?.some((t) => !Number.isSafeInteger(t))) throw new RangeError('bad quota snapshot');
  return (times ?? []).map((t) => Math.min(t, at)).sort((a, b) => a - b);
};

export interface SendWindows {
  /** Earliest epoch ms a call of `kind` may start, given the gap and every rolling window. */
  earliest(kind: QuotaKind, at: number): number;
  /** Counts a provider call that starts at `at`. */
  record(kind: QuotaKind, at: number): void;
  /** Sets the gap after a call that ended at `endAt`; `random` is uniform in [0, 1). */
  ended(endAt: number, random: number): void;
  /** Pruned copy for the supervisor to persist. */
  snapshot(at: number): QuotaSnapshot;
}

/**
 * Rolling windows over call start times. `initial` is a restarted child's snapshot, taken at `at0`.
 * The snapshot keeps start times only, so the end of the previous child's last call is unknown: it
 * ended within `sendTimeoutMs` of its start or, if it outlived that, before this child started (a
 * stall makes the supervisor replace the child). The first gap therefore counts from
 * `min(at0, lastStart + sendTimeoutMs)`, which covers every call that ended within its timeout; a
 * stalled call that ended between its timeout and the restart is the one case not covered.
 */
export function createSendWindows(
  limits: SendLimits,
  initial: QuotaSnapshot | undefined,
  at0: number,
): SendWindows {
  let sends = restore(initial?.sends, at0);
  let lookups = restore(initial?.lookups, at0);
  // Sorted, so the last element is the latest start (no spread: a large snapshot would overflow).
  const lastStart = Math.max(sends.at(-1) ?? -Infinity, lookups.at(-1) ?? -Infinity);
  let notBefore =
    lastStart > -Infinity ? Math.min(at0, lastStart + limits.sendTimeoutMs) + limits.minGapMs : 0;

  const prune = (at: number) => {
    sends = sends.filter((t) => t > at - DAY_MS);
    lookups = lookups.filter((t) => t > at - HOUR_MS);
  };

  return {
    earliest(kind, at) {
      prune(at);
      let t = Math.max(at, notBefore);
      const windows: [number[], number, number][] =
        kind === 'send'
          ? [
              [sends.filter((s) => s > at - HOUR_MS), limits.sendsPerHour, HOUR_MS],
              [sends, limits.sendsPerDay, DAY_MS],
            ]
          : [[lookups, limits.lookupsPerHour, HOUR_MS]];
      // The oldest start still counted against the ceiling frees the next slot when it expires.
      for (const [starts, max, span] of windows) {
        if (starts.length >= max) t = Math.max(t, starts[starts.length - max]! + span);
      }
      return t;
    },
    record(kind, at) {
      const list = kind === 'send' ? sends : lookups;
      list.push(at);
      list.sort((a, b) => a - b);
    },
    ended(endAt, random) {
      notBefore = endAt + limits.minGapMs + Math.floor(random * limits.jitterMs);
    },
    snapshot(at) {
      prune(at);
      return { sends: [...sends], lookups: [...lookups] };
    },
  };
}
