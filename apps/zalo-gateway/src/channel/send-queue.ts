// The only path from the core to a channel's `send` (CLAUDE.md invariant 6, ADR 0001, zalo-channel
// skill): one serial lane per Zalo account, priority manual > lookup > reminder > campaign, rolling
// hour and day ceilings (campaign + reminder at most 70% of them, so staff replies keep headroom), a
// minimum gap plus random jitter between provider calls. Lookups (zca `findUser`) share the gap but
// start only while no staff send is queued, so they never push a staff reply back; a reply that
// arrives during a lookup waits at most one call plus one gap. The child process builds
// its channel inside `createQueuedChannel`, so the raw channel never leaves this module. The core's
// BullMQ queue checks the limits again; this is the last line before Zalo. Pure: no SDK, no I/O, no
// logging; clock, sleep and RNG are injected. Not wired into main.ts yet.
import {
  accountScopeSchema,
  sendCommandSchema,
  sendResultSchema,
  type AccountScope,
  type MessagingChannel,
  type SendCommand,
  type SendResult,
} from '@spamkt/shared';
import {
  createSendWindows,
  resolveSendLimits,
  type QuotaKind,
  type QuotaSnapshot,
  type SendLimits,
} from './send-limits.js';

/**
 * Lets a restarted child resume its counts. `reserve` runs before every provider call and must
 * persist the reservation before it resolves; if it throws or outlives `sendTimeoutMs`, nothing is
 * sent. `release` (best effort) undoes a reservation whose call was then refused (closed or
 * disconnected meanwhile). Storage is the supervisor's job (not this module's).
 */
export interface QuotaHooks {
  initial?: QuotaSnapshot;
  reserve?: (kind: QuotaKind, at: number) => void | Promise<void>;
  release?: (kind: QuotaKind, at: number) => void | Promise<void>;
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

/**
 * Thrown by `lookup` when it did not get an answer; `failed` means `findUser` threw. Code only: the
 * SDK's error may carry the full phone number (invariant 7), so it never leaves this module.
 */
export class LookupRejectedError extends Error {
  constructor(readonly code: LookupError | 'timeout' | 'failed') {
    super(`lookup rejected: ${code}`);
    this.name = 'LookupRejectedError';
  }
}

/** `send` here is the queued one; the channel's own `send` stays inside this module. */
export interface QueuedChannel<U> extends MessagingChannel {
  /** Rate-limited `findUser(phone)` on the same serial lane: its own hourly window and lane. */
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
type Timer = { fired: Promise<Outcome>; abort: AbortController };
/** `finish` and `refuse` settle a promise, so a second call is a no-op. */
type Item = {
  kind: QuotaKind;
  enqueuedAt: number;
  call: () => unknown;
  finish: (outcome: Outcome) => void;
  refuse: (error: LookupError) => void;
};

const PRIORITIES = ['manual', 'lookup', 'reminder', 'campaign'] as const;
const KINDS: readonly QuotaKind[] = ['send', 'bulk', 'lookup'];

type Scoped = { tenantId: string; channelAccountId: string };
// Scope is always tenant + account (invariant 1), never the account id alone.
const sameScope = (a: Scoped, b: Scoped) =>
  a.tenantId === b.tenantId && a.channelAccountId === b.channelAccountId;

/** The channel's result, only when it is valid and about this very command. */
const resultFor = (command: SendCommand, raw: unknown): SendResult | undefined => {
  const parsed = sendResultSchema.safeParse(raw);
  return parsed.success &&
    sameScope(parsed.data, command) &&
    parsed.data.externalMessageId === command.externalMessageId
    ? parsed.data
    : undefined;
};

/** Sends staff/campaign messages for one account through one serial, rate-limited lane. */
export function createQueuedChannel<U>(
  create: () => MessagingChannel & UserLookup<U>,
  deps: SendQueueDeps,
  options: SendQueueOptions = {},
): QueuedChannel<U> {
  const limits = resolveSendLimits(options.limits);
  const windows = createSendWindows(limits, options.quota?.initial, deps.now(), deps.random());
  const inner = create();
  const lanes = new Map<(typeof PRIORITIES)[number], Item[]>(PRIORITIES.map((p) => [p, []]));
  let running = false;
  let closed = false;
  let stalled = false;
  let wake: AbortController | undefined;
  let current: Item | undefined;
  let account: AccountScope | undefined;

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
  // A status() that throws (session being torn down) counts as not connected: nothing is sent.
  const connected = () => {
    try {
      return inner.status()?.state === 'connected';
    } catch {
      return false;
    }
  };

  // Hands back a reserved slot that was not used (best effort: a failed release only over-counts).
  const giveBack = async (kind: QuotaKind, at: number) => {
    try {
      await options.quota?.release?.(kind, at);
    } catch {
      // Over-counts only.
    }
  };

  /** A `sendTimeoutMs` timer, or undefined if the sleep throws or rejects at once (not armed). */
  const arm = async (): Promise<Timer | undefined> => {
    const abort = new AbortController();
    let broken = false;
    try {
      const fired = deps.sleep(limits.sendTimeoutMs, abort.signal).then(
        (): Outcome => 'timeout',
        (): Outcome => {
          broken ||= !abort.signal.aborted;
          return 'timeout';
        },
      );
      // A sleep that rejects at once (bad options or signal) has run its handler after these ticks.
      for (let i = 0; i < 3; i++) await Promise.resolve();
      if (!broken) return { fired, abort };
    } catch {
      // Not armed: the caller starts nothing.
    }
    abort.abort();
    return undefined;
  };

  /** Starts `task` under an armed timer; a timer that fails later counts as a timeout. */
  const race = async (timer: Timer, task: () => unknown) => {
    const call = Promise.resolve()
      .then(task)
      .then(
        (ok): Outcome => ({ ok }),
        (err: unknown): Outcome => ({ err }),
      );
    const first = await Promise.race([call, timer.fired]);
    timer.abort.abort();
    return { first, call };
  };

  /** Runs one provider call; a call that outlives the timeout stalls the lane until it ends. */
  const execute = async (timer: Timer, item: Item) => {
    const { first, call } = await race(timer, item.call);
    item.finish(first);
    if (first !== 'timeout') return;
    // Never a second call while this one may still reach Zalo: fail everything fast instead.
    stalled = true;
    refuseAll('stalled');
    try {
      options.onStall?.();
    } catch {
      // The supervisor's own failure must not keep the lane stalled once the call ends.
    }
    await call;
    stalled = false;
  };

  /** One pass: drops items that would wait too long, then runs the first ready item or sleeps. */
  const step = async () => {
    current = undefined;
    const at = deps.now();
    const wait = Object.fromEntries(KINDS.map((k) => [k, windows.earliest(k, at) - at])) as Record<
      QuotaKind,
      number
    >;
    for (const item of queued()) {
      // maxWaitMs bounds the whole stay in the queue, time spent behind other lanes included.
      if (at - item.enqueuedAt + Math.max(0, wait[item.kind]) > limits.maxWaitMs) {
        remove(item);
        item.refuse('rate_limited');
      }
    }
    // First ready item in priority order: a lookup-limited lookup does not hold up sends. Lookups
    // wait while a staff send is queued, so they never take its gap.
    const pending = queued();
    const staff = lanes.get('manual')!.length > 0;
    const eligible = pending.filter((i) => i.kind !== 'lookup' || !staff);
    const item = eligible.find((i) => wait[i.kind] <= 0);
    if (!item) {
      if (pending.length === 0) return;
      // Re-pick after the sleep, or as soon as a command arrives (a manual send goes first) or
      // close() runs; a send never waits out a lookup's window (or the reverse).
      const kinds = KINDS.filter((k) => eligible.some((i) => i.kind === k));
      wake = new AbortController();
      await deps.sleep(Math.min(...kinds.map((k) => wait[k])), wake.signal).catch(() => undefined);
      return;
    }
    remove(item);
    current = item;
    // Checked before the reservation (no slot spent on a dead session) and right before the call.
    if (!connected()) return item.refuse('not_connected');
    const { kind } = item;
    const reserve = options.quota?.reserve;
    if (reserve) {
      const reserving = await arm();
      const reserved = reserving && (await race(reserving, () => reserve(kind, at))).first;
      // Unbounded, hung or failed: nothing sent, retryable (a hung one landing later over-counts).
      if (typeof reserved !== 'object' || 'err' in reserved)
        return item.refuse('quota_unavailable');
    }
    // The call's timer before the final checks, so nothing runs between them and the call.
    const timer = await arm();
    // close() or a disconnect may have come during the reservation: nothing reached Zalo yet.
    if (closed || !connected() || !timer) {
      timer?.abort.abort();
      if (reserve) void giveBack(kind, at);
      return item.refuse(closed ? 'closed' : timer ? 'not_connected' : 'quota_unavailable');
    }
    windows.record(kind, at);
    try {
      await execute(timer, item);
    } finally {
      windows.ended(deps.now(), deps.random());
    }
  };

  const pump = async () => {
    if (running) return;
    running = true;
    try {
      while (!closed && queued().length > 0) await step();
    } catch {
      // A throwing clock, sleep or RNG: settle everything (a no-op for an item already finished),
      // so no promise hangs and nothing more reaches Zalo. The next command restarts the pump.
      current?.refuse('quota_unavailable');
      refuseAll('quota_unavailable');
    } finally {
      running = false;
    }
  };

  const enqueue = (priority: (typeof PRIORITIES)[number], item: Omit<Item, 'enqueuedAt'>) => {
    if (closed) return item.refuse('closed');
    if (!account) return item.refuse('not_connected');
    if (stalled) return item.refuse('stalled');
    lanes.get(priority)!.push({ ...item, enqueuedAt: deps.now() });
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
    if (account && !sameScope(command, account)) {
      // A caller bug, never a send: this lane and its limits belong to one account only.
      throw new Error('send command is for another account');
    }
    // The lane follows the origin: campaign traffic always rides the campaign lane (invariant 6).
    const lane = command.origin === 'campaign' ? 'campaign' : command.priority;
    return new Promise<SendResult>((resolve) => {
      enqueue(lane, {
        // Only staff replies may use the reserved 30% of each window.
        kind: lane === 'manual' ? 'send' : 'bulk',
        call: () => inner.send(command),
        // Thrown, timed out, or a result that is invalid or about another message: Zalo may have
        // it, so ambiguous and never retried (owner Q on #51).
        finish: (o) =>
          resolve(
            (typeof o === 'object' && 'ok' in o && resultFor(command, o.ok)) ||
              failed(command, 'unknown', false),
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
      enqueue('lookup', {
        kind: 'lookup',
        call: () => inner.findUser(phone),
        finish: (o) =>
          o === 'timeout'
            ? reject(new LookupRejectedError('timeout'))
            : 'ok' in o
              ? resolve(o.ok as U)
              : reject(new LookupRejectedError('failed')),
        refuse: (e) => reject(new LookupRejectedError(e)),
      });
    });

  return {
    kind: inner.kind,
    start: async (scope) => {
      const parsed = accountScopeSchema.parse(scope);
      // Same tenant, account and kind (this lane's limits are for this channel kind only).
      if (parsed.kind !== inner.kind || (account && !sameScope(account, parsed))) {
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
    quota: () => windows.snapshot(),
    stalled: () => stalled,
    close: () => {
      closed = true;
      wake?.abort();
      refuseAll('closed');
    },
  };
}
