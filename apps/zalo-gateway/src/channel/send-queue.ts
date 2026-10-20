// The only path from the core to a channel's `send` (CLAUDE.md invariant 6, ADR 0001, zalo-channel
// skill): one serial lane per Zalo account, priority manual > reminder > campaign, rolling hour and
// day ceilings, a minimum gap plus random jitter between provider calls. The child process builds
// its channel inside `createQueuedChannel`, so the raw channel never leaves this module. The core's
// BullMQ queue checks the limits again; this is the last line before Zalo. Pure: no SDK, no I/O, no
// logging; clock, sleep and RNG are injected. Not wired into main.ts yet.
import {
  accountScopeSchema,
  sendCommandSchema,
  type AccountScope,
  type MessagingChannel,
  type SendCommand,
  type SendResult,
} from '@spamkt/shared';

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
  /** A command that would wait longer than this fails `rate_limited` (retryable) without a call. */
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

// Zero would switch a ceiling, the gap or the timeout off; only jitter and the wait may be 0.
const MAY_BE_ZERO: readonly (keyof SendLimits)[] = ['jitterMs', 'maxWaitMs'];

/** Merges overrides (undefined keeps the default) and refuses any value that is not a safe integer. */
export function resolveSendLimits(overrides: Partial<SendLimits> = {}): SendLimits {
  const limits: SendLimits = { ...DEFAULT_SEND_LIMITS };
  for (const key of Object.keys(limits) as (keyof SendLimits)[]) {
    const value = overrides[key] ?? DEFAULT_SEND_LIMITS[key];
    const min = MAY_BE_ZERO.includes(key) ? 0 : 1;
    if (!Number.isSafeInteger(value) || value < min) {
      throw new RangeError(`send limit ${key} must be an integer >= ${min}`);
    }
    limits[key] = value;
  }
  return limits;
}

export type QuotaKind = 'send' | 'lookup';

/** Wall-clock (epoch ms) start times: sends of the last 24 h, lookups of the last hour. */
export interface QuotaSnapshot {
  sends: number[];
  lookups: number[];
}

/**
 * Lets a restarted child resume its counts. `reserve` runs before every provider call and must
 * persist the reservation before it resolves; if it throws, nothing is sent. Storage is the
 * supervisor's job (not this module's).
 */
export interface QuotaHooks {
  initial?: QuotaSnapshot;
  reserve?: (kind: QuotaKind, at: number) => void | Promise<void>;
}

export interface SendQueueDeps {
  /** Epoch ms. Wall clock on purpose: the snapshot must survive a restart. */
  now: () => number;
  /** May resolve or reject early once `signal` aborts (node:timers/promises does). */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Uniform in [0, 1), like Math.random. */
  random: () => number;
}

/** The provider's lookup by phone (zca `findUser`); the only part of the channel a lookup sees. */
export interface UserLookup<U> {
  findUser(phone: string): Promise<U>;
}

/** Nothing reached Zalo, except `timeout` (the call may have). */
export type LookupError =
  'rate_limited' | 'quota_unavailable' | 'closed' | 'not_connected' | 'stalled';

/** Thrown by `lookup` when it did not get an answer. Errors from `findUser` itself pass through. */
export class LookupRejectedError extends Error {
  constructor(readonly code: LookupError | 'timeout') {
    super(`lookup rejected: ${code}`);
    this.name = 'LookupRejectedError';
  }
}

/** `send` here is the queued one; the channel's own `send` stays inside this module. */
export interface QueuedChannel<U> extends MessagingChannel {
  /** Rate-limited `findUser(phone)` on the same serial lane, with its own hourly window. */
  lookup(phone: string): Promise<U>;
  quota(): QuotaSnapshot;
  /** True while a timed-out provider call is still running: every command fails fast meanwhile. */
  stalled(): boolean;
  /** Fails every waiting item without a provider call. The in-flight call, if any, finishes. */
  close(): void;
}

export interface SendQueueOptions {
  limits?: Partial<SendLimits>;
  quota?: QuotaHooks;
  /** Called once per stall: the supervisor should restart the child (the session is suspect). */
  onStall?: () => void;
}

type Outcome = { ok: unknown } | { err: unknown } | 'timeout';
type Item = {
  kind: QuotaKind;
  call: () => unknown;
  finish: (outcome: Outcome) => void;
  refuse: (error: LookupError) => void;
};

const PRIORITIES = ['manual', 'reminder', 'campaign'] as const;

/** Ascending, integer-checked; a restored time in the future counts as now (clock stepped back). */
const restore = (times: number[] | undefined, at: number) => {
  if (times?.some((t) => !Number.isSafeInteger(t))) throw new RangeError('bad quota snapshot');
  return (times ?? []).map((t) => Math.min(t, at)).sort((a, b) => a - b);
};

/** Sends staff/campaign messages for one account through one serial, rate-limited lane. */
export function createQueuedChannel<U>(
  create: () => MessagingChannel & UserLookup<U>,
  deps: SendQueueDeps,
  options: SendQueueOptions = {},
): QueuedChannel<U> {
  const limits = resolveSendLimits(options.limits);
  const at0 = deps.now();
  const seen = {
    sends: restore(options.quota?.initial?.sends, at0),
    lookups: restore(options.quota?.initial?.lookups, at0),
  };
  const inner = create();
  const lanes = new Map<(typeof PRIORITIES)[number], Item[]>(PRIORITIES.map((p) => [p, []]));
  // A restarted child waits a full gap before its first call: the previous child may just have sent.
  const lastStart = Math.max(0, ...seen.sends, ...seen.lookups);
  let notBefore = lastStart > 0 ? lastStart + limits.minGapMs : 0;
  let running = false;
  let closed = false;
  let stalled = false;
  let wake: AbortController | undefined;
  let account: AccountScope | undefined;

  const prune = (at: number) => {
    seen.sends = seen.sends.filter((t) => t > at - DAY_MS);
    seen.lookups = seen.lookups.filter((t) => t > at - HOUR_MS);
  };

  /** Earliest time `kind` may start: the gap, then each rolling window's oldest-to-expire slot. */
  const earliest = (kind: QuotaKind, at: number): number => {
    prune(at);
    let t = Math.max(at, notBefore);
    const windows: [number[], number, number][] =
      kind === 'send'
        ? [
            [seen.sends.filter((s) => s > at - HOUR_MS), limits.sendsPerHour, HOUR_MS],
            [seen.sends, limits.sendsPerDay, DAY_MS],
          ]
        : [[seen.lookups, limits.lookupsPerHour, HOUR_MS]];
    for (const [starts, max, span] of windows) {
      if (starts.length >= max) t = Math.max(t, starts[starts.length - max]! + span);
    }
    return t;
  };

  const queued = () => PRIORITIES.flatMap((p) => lanes.get(p)!);
  const remove = (item: Item) => {
    for (const lane of lanes.values()) {
      const i = lane.indexOf(item);
      if (i >= 0) lane.splice(i, 1);
    }
  };
  const refuseAll = (error: LookupError) => {
    for (const lane of lanes.values()) for (const item of lane.splice(0)) item.refuse(error);
  };

  /** Runs one provider call; a call that outlives the timeout stalls the lane until it ends. */
  const execute = async (item: Item) => {
    const abort = new AbortController();
    const call = Promise.resolve()
      .then(item.call)
      .then(
        (ok): Outcome => ({ ok }),
        (err: unknown): Outcome => ({ err }),
      );
    const timeout = deps.sleep(limits.sendTimeoutMs, abort.signal).then(
      (): Outcome => 'timeout',
      (): Outcome => 'timeout',
    );
    const first = await Promise.race([call, timeout]);
    abort.abort();
    item.finish(first);
    if (first !== 'timeout') return;
    // Never a second call while this one may still reach Zalo: fail everything fast instead.
    stalled = true;
    refuseAll('stalled');
    options.onStall?.();
    await call;
    stalled = false;
  };

  const pump = async () => {
    if (running) return;
    running = true;
    try {
      while (!closed && queued().length > 0) {
        const at = deps.now();
        const wait = { send: earliest('send', at) - at, lookup: earliest('lookup', at) - at };
        for (const item of queued()) {
          if (wait[item.kind] > limits.maxWaitMs) {
            remove(item);
            item.refuse('rate_limited');
          }
        }
        // First ready item in priority order: a lookup-limited lookup does not hold up sends.
        const item = queued().find((i) => wait[i.kind] <= 0);
        if (!item) {
          const kinds = new Set(queued().map((i) => i.kind));
          // Re-pick after the sleep, or as soon as a command arrives: a manual send goes first,
          // and a send never waits out a lookup's window (or the reverse).
          if (kinds.size === 0) continue;
          wake = new AbortController();
          await deps
            .sleep(Math.min(...[...kinds].map((k) => wait[k])), wake.signal)
            .catch(() => undefined);
          continue;
        }
        remove(item);
        if (inner.status()?.state !== 'connected') {
          item.refuse('not_connected');
          continue;
        }
        const startedAt = deps.now();
        try {
          await options.quota?.reserve?.(item.kind, startedAt);
        } catch {
          item.refuse('quota_unavailable');
          continue;
        }
        // close() may have run during the reservation: the item is off the lane, so check here.
        if (closed) {
          item.refuse('closed');
          continue;
        }
        const list = item.kind === 'send' ? seen.sends : seen.lookups;
        list.push(startedAt);
        list.sort((a, b) => a - b);
        try {
          await execute(item);
        } finally {
          notBefore = deps.now() + limits.minGapMs + Math.floor(deps.random() * limits.jitterMs);
        }
      }
    } finally {
      running = false;
    }
  };

  const enqueue = (priority: (typeof PRIORITIES)[number], item: Item) => {
    if (closed) return item.refuse('closed');
    if (!account) return item.refuse('not_connected');
    if (stalled) return item.refuse('stalled');
    lanes.get(priority)!.push(item);
    wake?.abort();
    void pump();
  };

  const failed = (
    command: SendCommand,
    error: 'rate_limited' | 'not_connected' | 'temporary' | 'unknown',
    retryable: boolean,
  ): SendResult => ({
    status: 'failed',
    tenantId: command.tenantId,
    channelAccountId: command.channelAccountId,
    externalMessageId: command.externalMessageId,
    error,
    retryable,
  });

  const send = async (raw: SendCommand): Promise<SendResult> => {
    const command = sendCommandSchema.parse(raw);
    if (
      account &&
      (command.channelAccountId !== account.channelAccountId ||
        command.tenantId !== account.tenantId)
    ) {
      // A caller bug, never a send: this lane and its limits belong to one account only.
      throw new Error('send command is for another account');
    }
    // The lane follows the origin: a campaign never rides the manual lane (invariant 6).
    const lane =
      command.origin === 'campaign' && command.priority === 'manual'
        ? 'campaign'
        : command.priority;
    return new Promise<SendResult>((resolve) => {
      enqueue(lane, {
        kind: 'send',
        call: () => inner.send(command),
        // Thrown or timed out: Zalo may have it, so ambiguous and never retried (owner Q on #51).
        finish: (o) =>
          resolve(
            typeof o === 'object' && 'ok' in o
              ? (o.ok as SendResult)
              : failed(command, 'unknown', false),
          ),
        // Nothing reached Zalo: safe for the core to retry later.
        refuse: (e) =>
          resolve(
            failed(
              command,
              e === 'rate_limited'
                ? 'rate_limited'
                : e === 'quota_unavailable'
                  ? 'temporary'
                  : 'not_connected',
              true,
            ),
          ),
      });
    });
  };

  const lookup = (phone: string): Promise<U> =>
    new Promise<U>((resolve, reject) => {
      enqueue('manual', {
        kind: 'lookup',
        call: () => inner.findUser(phone),
        finish: (o) =>
          o === 'timeout'
            ? reject(new LookupRejectedError('timeout'))
            : 'ok' in o
              ? resolve(o.ok as U)
              : reject(o.err),
        refuse: (e) => reject(new LookupRejectedError(e)),
      });
    });

  return {
    kind: inner.kind,
    start: async (scope) => {
      const parsed = accountScopeSchema.parse(scope);
      if (account && account.channelAccountId !== parsed.channelAccountId) {
        throw new Error('queue is bound to another account');
      }
      await inner.start(parsed);
      // Bound only once the channel started: commands before that fail not_connected.
      account = parsed;
    },
    stop: () => inner.stop(),
    onEvent: (listener) => inner.onEvent(listener),
    downloadMedia: (ref, opts) => inner.downloadMedia(ref, opts),
    status: () => inner.status(),
    send,
    lookup,
    quota: () => {
      prune(deps.now());
      return { sends: [...seen.sends], lookups: [...seen.lookups] };
    },
    stalled: () => stalled,
    close: () => {
      closed = true;
      refuseAll('closed');
    },
  };
}
