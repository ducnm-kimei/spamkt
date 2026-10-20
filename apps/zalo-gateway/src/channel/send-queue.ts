// The only path from the core to a channel's `send` (CLAUDE.md invariant 6, ADR 0001, zalo-channel
// skill): one serial lane per Zalo account, priority manual > reminder > campaign, rolling hour and
// day ceilings, a minimum gap plus random jitter between provider calls. The child process builds
// its channel inside `createQueuedChannel`, so the raw `send` never leaves this module. The core's
// BullMQ queue checks the limits again; this is the last line before Zalo. Pure: no SDK, no I/O, no
// logging; clock, sleep and RNG are injected. Not wired into main.ts yet.
import {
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
  /** After this a send is reported ambiguous; the provider call itself is never abandoned. */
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

export type QuotaKind = 'send' | 'lookup';

/** Wall-clock (epoch ms) start times, oldest first: sends of the last 24 h, lookups of the last hour. */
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
  sleep: (ms: number) => Promise<void>;
  /** Uniform in [0, 1), like Math.random. */
  random: () => number;
}

export type LookupError = 'rate_limited' | 'quota_unavailable' | 'closed';

/** Thrown by `lookup` when the task was never started. Errors from the task itself pass through. */
export class LookupRejectedError extends Error {
  constructor(readonly code: LookupError) {
    super(`lookup rejected: ${code}`);
    this.name = 'LookupRejectedError';
  }
}

/** `send` here is the queued one; the channel's own `send` stays inside this module. */
export interface QueuedChannel<C extends MessagingChannel> extends MessagingChannel {
  /**
   * Runs a rate-limited lookup (zca `findUser`) on the same serial lane, as manual priority. The
   * task gets the channel with `send` removed, so a lookup cannot send.
   */
  lookup<T>(task: (channel: Omit<C, 'send'>) => Promise<T>): Promise<T>;
  quota(): QuotaSnapshot;
  /** Fails every waiting item without a provider call. The in-flight call, if any, finishes. */
  close(): void;
}

type Settle = (outcome: { result: SendResult } | { error: LookupError }) => void;
type Item = { kind: QuotaKind; run: () => Promise<void>; settle: Settle };

const PRIORITIES = ['manual', 'reminder', 'campaign'] as const;

/** Sends staff/campaign messages for one account through one serial, rate-limited lane. */
export function createQueuedChannel<C extends MessagingChannel>(
  create: () => C,
  deps: SendQueueDeps,
  options: { limits?: Partial<SendLimits>; quota?: QuotaHooks } = {},
): QueuedChannel<C> {
  const inner = create();
  const limits = { ...DEFAULT_SEND_LIMITS, ...options.limits };
  const seen = {
    sends: [...(options.quota?.initial?.sends ?? [])],
    lookups: [...(options.quota?.initial?.lookups ?? [])],
  };
  const lanes = new Map<(typeof PRIORITIES)[number], Item[]>(PRIORITIES.map((p) => [p, []]));
  // A restarted child waits a full gap before its first call: the previous child may just have sent.
  const lastStart = Math.max(0, ...seen.sends, ...seen.lookups);
  let notBefore = lastStart > 0 ? lastStart + limits.minGapMs : 0;
  let running = false;
  let closed = false;
  let account: AccountScope | undefined;

  const forbidSend = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'send') throw new Error('send bypasses the account queue (invariant 6)');
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Omit<C, 'send'>;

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

  const next = (): Item | undefined => {
    for (const p of PRIORITIES) {
      const lane = lanes.get(p)!;
      if (lane.length > 0) return lane[0];
    }
    return undefined;
  };
  const remove = (item: Item) => {
    for (const lane of lanes.values()) {
      const i = lane.indexOf(item);
      if (i >= 0) lane.splice(i, 1);
    }
  };

  const pump = async () => {
    if (running) return;
    running = true;
    try {
      for (let item = next(); item && !closed; item = next()) {
        const at = deps.now();
        const wait = earliest(item.kind, at) - at;
        if (wait > limits.maxWaitMs) {
          remove(item);
          item.settle({ error: 'rate_limited' });
          continue;
        }
        if (wait > 0) {
          // Re-pick after the sleep: a manual send that arrived meanwhile goes first.
          await deps.sleep(wait);
          continue;
        }
        remove(item);
        const startedAt = deps.now();
        try {
          await options.quota?.reserve?.(item.kind, startedAt);
        } catch {
          item.settle({ error: 'quota_unavailable' });
          continue;
        }
        (item.kind === 'send' ? seen.sends : seen.lookups).push(startedAt);
        try {
          await item.run();
        } finally {
          notBefore = deps.now() + limits.minGapMs + Math.floor(deps.random() * limits.jitterMs);
        }
      }
    } finally {
      running = false;
    }
  };

  const enqueue = (priority: (typeof PRIORITIES)[number], item: Item) => {
    if (closed) return item.settle({ error: 'closed' });
    lanes.get(priority)!.push(item);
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

  const send = (raw: SendCommand): Promise<SendResult> => {
    const command = sendCommandSchema.parse(raw);
    if (
      account &&
      (command.channelAccountId !== account.channelAccountId ||
        command.tenantId !== account.tenantId)
    ) {
      // A caller bug, never a send: this lane and its limits belong to one account only.
      throw new Error('send command is for another account');
    }
    return new Promise<SendResult>((resolve) => {
      const settle: Settle = (o) => {
        if ('result' in o) return resolve(o.result);
        // Nothing reached Zalo: safe for the core to retry later.
        resolve(
          failed(
            command,
            o.error === 'rate_limited'
              ? 'rate_limited'
              : o.error === 'closed'
                ? 'not_connected'
                : 'temporary',
            true,
          ),
        );
      };
      const run = async () => {
        let timer = false;
        // A synchronous throw must not stall the lane: it becomes the same ambiguous result.
        const call = Promise.resolve()
          .then(() => inner.send(command))
          .then(
            (result) => ({ result }),
            () => ({ result: failed(command, 'unknown', false) }),
          );
        // Delivery unknown after a timeout or a thrown call (Zalo may have it): ambiguous, never
        // retried here (owner question on #51). The lane stays busy until the call really ends.
        const timeout = deps.sleep(limits.sendTimeoutMs).then(() => {
          timer = true;
          return { result: failed(command, 'unknown', false) };
        });
        settle(await Promise.race([call, timeout]));
        if (timer) await call;
      };
      enqueue(command.priority, { kind: 'send', run, settle });
    });
  };

  const lookup = <T>(task: (channel: Omit<C, 'send'>) => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const settle: Settle = (o) => {
        if ('error' in o) reject(new LookupRejectedError(o.error));
      };
      const run = () =>
        Promise.resolve()
          .then(() => task(forbidSend))
          .then(resolve, reject);
      enqueue('manual', { kind: 'lookup', run, settle });
    });

  return {
    kind: inner.kind,
    start: (scope) => {
      account = scope;
      return inner.start(scope);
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
    close: () => {
      closed = true;
      for (const lane of lanes.values())
        for (const item of lane.splice(0)) item.settle({ error: 'closed' });
    },
  };
}
