// One Zalo account's session child (ADR 0001, invariants 4-7): durable ingress, raw recovery
// (recover() BEFORE the session opens, then start(), #127) and the queued zca channel. IPC is
// validated both ways, scoped to this account. `start` opens Redis (config and credentials only
// now); a send before `running` or while stopping is refused unsent; a provider call waits for the
// supervisor's `recorded` quota ack. `history` comes only once durable (zca-port), so liveness
// follows durability. Probe failure, 1006, a sticky ingest fault: exit `restart`; 3000/3003 or a
// declined/expired QR: `terminal`; a scope or config fault: `blocked`. Shutdown: intake closed,
// queued sends refused, the in-flight one settles via the queue timeout (ambiguous = `unknown`,
// never resent), correlation drained, tail + writer flushed, Redis and IPC closed, QR withdrawn,
// then `exit`, within shutdownTimeoutMs. Only stable codes leave (never credentials, QR, text).
import { setTimeout as sleep } from 'node:timers/promises';
import { sessionStatusSchema, type SendCommand, type SendResult } from '@spamkt/shared';
import { type EntryContext, Ingress } from '../channel/ingest.js';
import { EchoCorrelator } from '../channel/origin.js';
import { RawConsumer, type RawStreamClient } from '../channel/raw-consumer.js';
import { resolveSendLimits, type QuotaSnapshot, type SendLimits } from '../channel/send-limits.js';
import { failed, type QueuedChannel, type SendQueueDeps } from '../channel/send-queue.js';
import { createZcaChannel } from '../channel/zca-adapter.js';
import type { ZcaSdkFactory } from '../channel/zca-port.js';
import { GatewayConfigError } from '../config.js';
import { EventStreamWriter, StreamWriteError, type StreamClient } from '../stream.js';
import * as ipc from './ipc.js';
import { systemScheduler, type Scheduler } from './lifecycle.js';

/**
 * Exit codes for the supervisor (h2); 1 is also Node's crash code (a crash restarts). `terminal`:
 * the owner must act; `blocked`: configuration or scope fault. Neither restarts automatically.
 */
export const CHILD_EXIT = { stopped: 0, restart: 1, terminal: 64, blocked: 78 } as const;
export type ExitKind = keyof typeof CHILD_EXIT;
export const QUOTA_TIMEOUT_MS = 10_000; // < sendTimeoutMs, whose own bound comes later
export const SHUTDOWN_TIMEOUT_MS = 120_000; // > sendTimeoutMs + the writer's worst flush

/** The account's Redis, opened once `start` arrived; `close` never rejects. */
export type WorkerStore = { stream: StreamClient; raw: RawStreamClient; close(): Promise<void> };

export interface WorkerDeps {
  scope: ipc.IpcScope; // trusted: from the supervisor's fork arguments (two UUIDs, no secret)
  post: (message: ipc.ChildMessage) => Promise<void>; // resolves once handed to the IPC channel
  exit: (code: number) => void;
  open: () => Promise<WorkerStore>; // reads the config: GatewayConfigError blocks
  onError?: (code: string) => void; // stable lower_snake codes only
  time?: SendQueueDeps;
  scheduler?: Scheduler;
  sdk?: ZcaSdkFactory; // tests: a fake, never real Zalo
  limits?: Partial<SendLimits>;
  quotaTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

const systemTime: SendQueueDeps = {
  now: () => performance.now(),
  wall: Date.now,
  random: Math.random,
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
};
type Start = Extract<ipc.SupervisorMessage, { type: 'start' }>;
type Waiter = { resolve: () => void; reject: (err: Error) => void; timer: unknown };

export class SessionWorker {
  readonly #d: WorkerDeps;
  readonly #time: SendQueueDeps;
  readonly #scheduler: Scheduler;
  #phase: 'idle' | 'starting' | 'running' | 'stopping' = 'idle';
  #opening: Promise<unknown> = Promise.resolve();
  #store: WorkerStore | null = null;
  #writer: EventStreamWriter | null = null;
  #ingress: Ingress | null = null;
  #consumer: RawConsumer | null = null;
  #channel: QueuedChannel<never> | null = null;
  readonly #sends = new Map<string, { command: SendCommand; done: Promise<void> }>();
  readonly #quota = new ipc.PendingRequests();
  readonly #waiting = new Map<string, Waiter>(); // the quota requests' resolvers and timers
  readonly #outbox = new Set<Promise<void>>();
  #qrShown = false;
  #down: Promise<void> | null = null;

  constructor(deps: WorkerDeps) {
    this.#d = deps;
    this.#time = deps.time ?? systemTime;
    this.#scheduler = deps.scheduler ?? systemScheduler;
  }

  /** One IPC message from the supervisor, as received. Never throws. */
  handle(raw: unknown): void {
    let m: ipc.SupervisorMessage;
    try {
      m = ipc.parseSupervisorMessage(raw, this.#d.scope);
    } catch (err) {
      const code = err instanceof ipc.IpcError ? err.code : 'IPC_INVALID';
      this.#report(code.toLowerCase());
      // Another account's message: a supervisor or configuration fault, never served.
      if (code === 'IPC_SCOPE_MISMATCH') void this.#finish('blocked', 'ipc_scope_mismatch');
      return;
    }
    if (m.type === 'start') void this.#start(m);
    else if (m.type === 'send') this.#send(m.requestId, m.command);
    else if (m.type === 'quota_ack') this.#quotaAck(m);
    else void this.stop();
  }

  stop(): Promise<void> {
    // planned: `stop`, signal, IPC disconnect
    return this.#finish('stopped', null);
  }

  async #start(m: Start): Promise<void> {
    if (this.#phase !== 'idle') return this.#report('start_refused'); // started or stopping
    this.#phase = 'starting';
    try {
      const limits = resolveSendLimits(this.#d.limits);
      const opening = this.#d.open();
      this.#opening = opening.catch(() => undefined);
      const store = (this.#store = await opening);
      if (this.#down) return;
      const { account } = m;
      const writer = (this.#writer = new EventStreamWriter(store.stream, account));
      const { now: monotonicNow } = this.#time;
      const { sendTimeoutMs } = limits;
      const ingress = (this.#ingress = new Ingress({
        writer,
        correlator: new EchoCorrelator<EntryContext>({ monotonicNow, sendTimeoutMs }),
        scope: { ...this.#d.scope, selfUid: account.selfUid ?? null },
        onComplete: (raw) => this.#consumer?.complete(raw), // XACK once terminal
        onFatal: (err) => this.#fatal(err),
        onError: () => this.#report('complete_failed'),
      }));
      const consumer = (this.#consumer = new RawConsumer({
        ...{ client: store.raw, scope: account, ingress, writer },
        onFatal: () => void this.#finish('restart', 'raw_tail_failed'),
        onError: () => this.#report('raw_consumer_error'),
      }));
      await consumer.recover(); // what a dead child left, before any new input
      if (this.#down) return;
      consumer.start();
      this.#channel = this.#createChannel(m, ingress, limits);
      await this.#channel.start(account);
      if (!this.#down) this.#phase = 'running';
    } catch (err) {
      if (this.#channel || this.#down) return; // a channel start failure ended through onEnd
      const blocked = err instanceof GatewayConfigError;
      const reason = blocked ? 'config_invalid' : 'start_failed';
      void this.#finish(blocked ? 'blocked' : 'restart', reason);
    }
  }

  #createChannel(m: Start, ingress: Ingress, limits: SendLimits): QueuedChannel<never> {
    const scope = this.#d.scope;
    const channel = createZcaChannel(
      {
        ingress,
        credentials: m.credentials,
        // To the supervisor, which encrypts and stores them (h2); a failed hand-over is fatal.
        onCredentials: (credentials) => this.#post({ type: 'credentials', ...scope, credentials }),
        onQr: (event) => {
          this.#qrShown = event.type === 'qr';
          return this.#post({ ...event, ...scope });
        },
        onEnd: (end) => void this.#finish(end.kind === 'terminal' ? 'terminal' : 'restart', null),
        onError: (code) => this.#report(code),
        sdk: this.#d.sdk,
        scheduler: this.#scheduler,
      },
      this.#time,
      {
        limits,
        quota: { initial: m.quota ?? undefined, reserve: (lists) => this.#reserve(lists) },
        onStall: () => void this.#finish('restart', 'send_stalled'),
      },
    );
    channel.onEvent((event) => {
      if (event.type !== 'status') return;
      if (event.state === 'connected') this.#clearQr('scanned');
      void this.#post({ type: 'status', ...scope, status: event });
    });
    return channel;
  }

  #send(requestId: string, command: SendCommand): void {
    if (this.#sends.has(requestId)) return this.#report('duplicate_request'); // never twice
    if (this.#phase !== 'running' || !this.#channel) {
      return this.#reply(requestId, failed(command, 'not_connected', true)); // unsent
    }
    const done = this.#channel
      .send(command)
      .catch(() => failed(command, 'unknown', false)) // ambiguous: never retried
      .then((result) => void (this.#sends.delete(requestId) && this.#reply(requestId, result)));
    this.#sends.set(requestId, { command, done });
  }

  #reply(requestId: string, result: SendResult): void {
    void this.#post({ type: 'send_result', ...this.#d.scope, requestId, result });
  }

  /** The queue's reserve hook: resolves only on `recorded`, so the provider is called after it. */
  #reserve(lists: readonly (keyof QuotaSnapshot)[]): Promise<void> {
    if (this.#down) return Promise.reject(new Error('stopping'));
    const kind = lists.includes('bulk') ? 'bulk' : lists.includes('lookups') ? 'lookup' : 'send';
    const id = this.#quota.open({ type: 'quota_ack', kind });
    const at = Math.trunc(this.#time.wall());
    return new Promise<void>((resolve, reject) => {
      const ms = this.#d.quotaTimeoutMs ?? QUOTA_TIMEOUT_MS;
      const timer = this.#scheduler.setTimeout(() => this.#settle(id, false, 'quota_timeout'), ms);
      this.#waiting.set(id, { resolve, reject, timer });
      this.#post({ type: 'quota_request', ...this.#d.scope, requestId: id, kind, at }).catch(() =>
        this.#settle(id, false, 'quota_post_failed'),
      );
    });
  }

  #quotaAck(m: Extract<ipc.SupervisorMessage, { type: 'quota_ack' }>): void {
    try {
      this.#quota.settle(m); // the kind this very request awaits
    } catch {
      return this.#report('quota_ack_uncorrelated'); // late (after its timeout) or foreign
    }
    this.#settle(m.requestId, m.outcome === 'recorded', 'quota_unavailable');
  }

  /** Settles a reservation once, with its timer and its PendingRequests entry. */
  #settle(id: string, recorded: boolean, code: string): void {
    const waiter = this.#waiting.get(id);
    if (!waiter) return;
    this.#waiting.delete(id);
    this.#quota.drop(id);
    this.#scheduler.clearTimeout(waiter.timer);
    if (recorded) return waiter.resolve();
    this.#report(code);
    waiter.reject(new Error(code));
  }

  #fatal(err: unknown): void {
    const scope = err instanceof StreamWriteError && err.code === 'scope_mismatch';
    void this.#finish(scope ? 'blocked' : 'restart', scope ? 'scope_mismatch' : 'ingest_failed');
  }

  /** Once. `reason` null: the channel already reported the final status. */
  #finish(kind: ExitKind, reason: string | null): Promise<void> {
    this.#down ??= this.#shutdown(kind, reason);
    return this.#down;
  }

  async #shutdown(kind: ExitKind, reason: string | null): Promise<void> {
    this.#phase = 'stopping'; // intake closed
    let timer: unknown;
    const ms = this.#d.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS;
    const deadline = new Promise<true>(
      (r) => (timer = this.#scheduler.setTimeout(() => r(true), ms)),
    );
    const step = (run: () => Promise<unknown> | undefined, code: string) =>
      Promise.try(run).catch(() => this.#report(code));
    const flush = async () => {
      await this.#opening;
      await step(() => this.#channel?.close(), 'close_failed'); // queued refused; drained
      await Promise.all([...this.#sends.values()].map((s) => s.done));
      await step(() => this.#ingress?.drain(), 'drain_failed'); // send notices, held echoes
      await step(() => this.#consumer?.stop(), 'raw_stop_failed'); // XACKs settled
      await step(() => this.#writer?.close(), 'writer_close_failed');
      return false;
    };
    const timedOut = await Promise.race([flush(), deadline]);
    if (timedOut) this.#report('shutdown_timeout');
    for (const [requestId, { command }] of this.#sends) {
      this.#sends.delete(requestId); // still in flight: ambiguous, never resent
      this.#reply(requestId, failed(command, 'unknown', false));
    }
    for (const id of [...this.#waiting.keys()]) this.#settle(id, false, 'quota_stopped');
    this.#clearQr('expired');
    if (reason !== null) this.#finalStatus(kind === 'blocked' ? 'blocked' : 'disconnected', reason);
    if (!timedOut) await this.#store?.close();
    this.#scheduler.clearTimeout(timer);
    while (this.#outbox.size > 0) await Promise.allSettled([...this.#outbox]);
    this.#d.exit(CHILD_EXIT[kind]);
  }

  #finalStatus(state: 'blocked' | 'disconnected', reason: string): void {
    const last = this.#channel?.status();
    const status = sessionStatusSchema.parse({
      ...{ ...this.#d.scope, state, reason, closeCode: null, selfUid: last?.selfUid ?? null },
      ...{ lastProbeAt: last?.lastProbeAt ?? null, at: new Date(this.#time.wall()).toISOString() },
    });
    void this.#post({ type: 'status', ...this.#d.scope, status });
  }

  /** The QR the supervisor shows is withdrawn on connection and at exit. */
  #clearQr(reason: 'scanned' | 'expired'): void {
    if (!this.#qrShown) return;
    this.#qrShown = false;
    void this.#post({ type: 'qr_cleared', ...this.#d.scope, reason });
  }

  /** Validated before it leaves (a stale QR, a bad shape): dropped with a code, never sent. */
  #post(message: ipc.ChildMessage): Promise<void> {
    const parse = () => ipc.parseChildMessage(message, this.#d.scope, this.#time.wall());
    const sent = Promise.try(() => this.#d.post(parse()));
    const tracked = sent.catch(() => this.#report('ipc_post_failed')); // observes `sent` too
    this.#outbox.add(tracked);
    void tracked.finally(() => this.#outbox.delete(tracked));
    return sent;
  }

  #report(code: string): void {
    void Promise.try(() => this.#d.onError?.(code)).catch(() => undefined); // never breaks us
  }
}
