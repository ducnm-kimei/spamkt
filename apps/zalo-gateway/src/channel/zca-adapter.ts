// The zca-js MessagingChannel of one Zalo account (invariants 4-7, ADR 0001), over ZcaPort (the only
// zca-js importer). Built ONLY through createZcaChannel, i.e. inside createQueuedChannel: the raw
// adapter never leaves this module, so no send bypasses the per-account queue (invariant 6).
// • Sends: `sendStarted` (the correlator's begin) is awaited before the SDK call; a rejection, or no
//   answer within START_BUDGET of sendTimeoutMs, means nothing is sent (`temporary`, retryable) and a
//   late begin is undone with `sendFailed`. Then ONE sendText: its msgId goes to `sendCompleted`, a
//   throw to `sendFailed`. A success without msgId stays `sent` (the core correlates, decision
//   1(a)); an SDK throw is `unknown`, never retried (the request may have left). The queue's own
//   sendTimeoutMs race bounds the call: after it the lane stalls for good (no later provider call);
//   the SDK call is not abandoned here, so a late msgId still reaches the correlator. Notification
//   failures (ingress) never rewrite a send's result: they go to `onError`.
// • Inputs: the port feeds the Ingress directly (message, undo, old_messages, auxiliary); listener
//   session events drive SessionLifecycle, whose statuses are this channel's `status()` and its
//   `onEvent` status events. Catch-up and probes ask both thread types; `input_failed` asks again.
// • `sweep()` runs every `sweepEveryMs`; `stop()` stops the socket first, then `drain()`s the ingress
//   (held echoes are emitted as provisional other_device; the core upgrades them).
// • `onEnd` once: the child exits (supervisor restarts unless `terminal`). Only stable codes leave
//   this module: never message text, phone numbers, cookies or QR images in errors (invariant 7).
import {
  type AccountScope,
  type InboundEventListener,
  type MessagingChannel,
  type SendCommand,
  type SendErrorCode,
  type SendResult,
  type SessionStatus,
} from '@spamkt/shared';
import type { ZaloCredentials } from '../session/credentials-schema.js';
import {
  SessionLifecycle,
  systemScheduler,
  type LifecycleOutcome,
  type Scheduler,
} from '../session/lifecycle.js';
import type { Ingress } from './ingest.js';
import type { PendingSend, SentIds } from './origin.js';
import { resolveSendLimits } from './send-limits.js';
import {
  createQueuedChannel,
  type QueuedChannel,
  type SendQueueDeps,
  type SendQueueOptions,
  type UserLookup,
} from './send-queue.js';
import { ZcaPort, ZcaPortError, type ZcaPortEvent, type ZcaSdkFactory } from './zca-port.js';

export const DEFAULT_SWEEP_EVERY_MS = 10_000;
/** Share of sendTimeoutMs that `sendStarted` may take; the rest is left to the SDK call. */
export const START_BUDGET = 1 / 3;

export type ZcaIngress = Pick<
  Ingress,
  | 'message'
  | 'undo'
  | 'history'
  | 'auxiliary'
  | 'sendStarted'
  | 'sendCompleted'
  | 'sendFailed'
  | 'sweep'
  | 'drain'
>;

export type SessionEnd =
  | LifecycleOutcome
  | {
      kind: 'restart';
      reason: 'consumer_failed' | 'listener_errors' | 'login_failed';
      closeCode: null;
    };

export type ZcaChannelErrorCode = 'already_started' | 'media_unsupported' | 'lookup_unsupported';
export class ZcaChannelError extends Error {
  readonly code: ZcaChannelErrorCode; // a plain field: Node type stripping has no parameter props
  constructor(code: ZcaChannelErrorCode) {
    super(code);
    this.name = 'ZcaChannelError';
    this.code = code;
  }
}

export interface ZcaChannelOptions {
  ingress: ZcaIngress;
  /** Saved login info (decrypted by the child); without it, or if refused, a QR login runs. */
  credentials?: ZaloCredentials | null;
  /** New login info after a QR login: must persist before resolving (a rejection is fatal). */
  onCredentials: (credentials: ZaloCredentials) => unknown;
  /** QR shown / cleared, for the owner's connect screen (a rejection is fatal). Never logged. */
  onQr?: (event: Extract<ZcaPortEvent, { type: 'qr' | 'qr_cleared' }>) => unknown;
  /** Called once when the session ends: the child exits. */
  onEnd: (end: SessionEnd) => void;
  /** Stable codes only (`input_failed`, `send_notice_failed`, ...). */
  onError?: (code: string) => void;
  sdk?: ZcaSdkFactory;
  scheduler?: Scheduler;
  sweepEveryMs?: number;
}

/** The account's channel: the zca adapter inside its own per-account send queue. */
export function createZcaChannel(
  options: ZcaChannelOptions,
  deps: SendQueueDeps,
  queue: SendQueueOptions = {},
): QueuedChannel<never> {
  const startBudgetMs = Math.floor(resolveSendLimits(queue.limits).sendTimeoutMs * START_BUDGET);
  return createQueuedChannel(() => new ZcaAdapter(options, deps, startBudgetMs), deps, queue);
}

const identity = (c: SendCommand): PendingSend => ({
  channelAccountId: c.channelAccountId,
  externalMessageId: c.externalMessageId,
  origin: c.origin,
  threadType: c.threadType,
  threadId: c.threadId,
});

const failed = (c: SendCommand, error: SendErrorCode, retryable: boolean): SendResult => ({
  status: 'failed',
  tenantId: c.tenantId,
  channelAccountId: c.channelAccountId,
  externalMessageId: c.externalMessageId,
  error,
  retryable,
});

class ZcaAdapter implements MessagingChannel, UserLookup<never> {
  readonly kind = 'zalo_personal' as const;
  readonly #o: ZcaChannelOptions;
  readonly #deps: SendQueueDeps;
  readonly #startBudgetMs: number;
  readonly #port: ZcaPort;
  readonly #scheduler: Scheduler;
  readonly #listeners = new Set<InboundEventListener>();
  #lifecycle: SessionLifecycle | null = null;
  #started = false;
  #stopping: Promise<void> | null = null;
  #ended = false;
  #sweep: unknown = null;

  constructor(options: ZcaChannelOptions, deps: SendQueueDeps, startBudgetMs: number) {
    this.#o = options;
    this.#deps = deps;
    this.#startBudgetMs = startBudgetMs;
    this.#scheduler = options.scheduler ?? systemScheduler;
    this.#port = new ZcaPort({
      inputs: options.ingress,
      onEvent: (event) => this.#onPortEvent(event),
      ...(options.sdk ? { sdk: options.sdk } : {}),
      now: deps.wall,
      clock: deps.now,
    });
  }

  async start(account: AccountScope): Promise<void> {
    if (this.#started) throw new ZcaChannelError('already_started');
    this.#started = true;
    const lifecycle = new SessionLifecycle({
      account, // validated by the queue and again by the lifecycle
      requestHistory: () => this.#requestHistory(),
      report: (status) => this.#publish(status),
      end: (outcome) => this.#end(outcome),
      now: this.#deps.wall,
      monotonicNow: this.#deps.now,
      scheduler: this.#scheduler,
      onError: () => this.#report('lifecycle_error'),
    });
    this.#lifecycle = lifecycle;
    lifecycle.begin();
    try {
      await this.#login();
      this.#port.start();
    } catch (err) {
      if (!this.#stopping) this.#end({ kind: 'restart', reason: 'login_failed', closeCode: null });
      throw err instanceof ZcaPortError ? err : new ZcaPortError('start_failed');
    }
    this.#scheduleSweep();
  }

  async #login(): Promise<void> {
    const saved = this.#o.credentials;
    if (saved) {
      try {
        return await this.#port.loginSaved(saved);
      } catch (err) {
        if (err instanceof ZcaPortError && err.code === 'stopped') throw err;
        this.#report('saved_login_failed'); // falls back to QR, like the spike
      }
    }
    await this.#port.loginQR();
  }

  stop(): Promise<void> {
    this.#stopping ??= (async () => {
      this.#clearSweep();
      this.#port.stop(); // no input after this point
      this.#lifecycle?.stop();
      try {
        await this.#o.ingress.drain(); // held echoes out, every earlier entry durable
      } catch {
        this.#report('drain_failed'); // not acked: the stream redelivers, catch-up refetches
      }
    })();
    return this.#stopping;
  }

  onEvent(listener: InboundEventListener): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  status(): SessionStatus | null {
    return this.#lifecycle?.current() ?? null;
  }

  async send(command: SendCommand): Promise<SendResult> {
    if (!this.#lifecycle || this.#stopping || this.#ended) {
      return failed(command, 'not_connected', true);
    }
    const send = identity(command);
    if (!(await this.#begin(send))) return failed(command, 'temporary', true);
    let ids: SentIds;
    try {
      ids = await this.#port.sendText(command.content.text, command.threadId, command.threadType);
    } catch (err) {
      this.#notice(this.#o.ingress.sendFailed(send));
      // Only `send_failed` comes from the SDK call itself; the others refuse before it.
      const ambiguous = !(err instanceof ZcaPortError) || err.code === 'send_failed';
      return ambiguous ? failed(command, 'unknown', false) : failed(command, 'not_connected', true);
    }
    // Not awaited: a failing ingress must neither delay nor rewrite a send that happened.
    this.#notice(this.#o.ingress.sendCompleted(send, ids));
    return {
      status: 'sent',
      tenantId: command.tenantId,
      channelAccountId: command.channelAccountId,
      externalMessageId: command.externalMessageId,
      externalEventId: ids.externalEventId ?? null,
      cliMsgId: ids.cliMsgId ?? null,
      sentAt: this.#isoNow(),
    };
  }

  /** True once begin ran within the budget and the channel is still live: the SDK may be called. */
  async #begin(send: PendingSend): Promise<boolean> {
    const t0 = this.#deps.now();
    const started = this.#o.ingress.sendStarted(send);
    const abort = new AbortController();
    const budget = Promise.try(() => this.#deps.sleep(this.#startBudgetMs, abort.signal));
    const ok = await Promise.race([
      started.then(
        () => true,
        () => false,
      ),
      budget.then(
        () => false,
        () => false,
      ),
    ]);
    abort.abort();
    // Timers fire late, never early: the monotonic check also catches a late budget timer.
    const live = ok && this.#deps.now() - t0 <= this.#startBudgetMs && !this.#stopping;
    if (!live) {
      // A begin that ran (now or later) is undone, so the correlator does not wait for this send.
      void started.then(
        () => this.#notice(this.#o.ingress.sendFailed(send)),
        () => undefined,
      );
    }
    return live;
  }

  findUser(): Promise<never> {
    return Promise.reject(new ZcaChannelError('lookup_unsupported'));
  }

  downloadMedia(): Promise<never> {
    return Promise.reject(new ZcaChannelError('media_unsupported'));
  }

  /** A throw or rejection here is fatal in the port (`consumer_failed`): the child exits. */
  #onPortEvent(event: ZcaPortEvent): unknown {
    const lifecycle = this.#lifecycle;
    switch (event.type) {
      case 'qr':
        lifecycle?.qrRequired();
        return this.#o.onQr?.(event);
      case 'qr_cleared':
        return this.#o.onQr?.(event);
      case 'credentials':
        return this.#o.onCredentials(event.credentials);
      case 'connected':
        return lifecycle?.socketConnected();
      case 'history':
        return lifecycle?.historyReceived();
      case 'disconnected':
        return lifecycle?.socketDisconnected(event.closeCode);
      case 'closed':
        return lifecycle?.socketClosed(event.closeCode);
      case 'error':
        this.#report(event.code);
        // A rejected input is sticky in the ingress (its onFatal exits the child) or a refused
        // call; either way ask Zalo again for what may be missing (#129).
        if (event.code === 'input_failed') this.#catchUp();
        return;
      case 'fatal':
        return this.#end({ kind: 'restart', reason: event.code, closeCode: null });
    }
  }

  /** Catch-up and probe (spike rule 2): both thread types, so group messages are caught up too. */
  #requestHistory(): void {
    this.#port.requestHistory('user');
    this.#port.requestHistory('group');
  }

  #catchUp(): void {
    try {
      this.#requestHistory();
    } catch {
      this.#report('history_failed'); // not connected: the next connection catches up anyway
    }
  }

  #publish(status: SessionStatus): void {
    for (const listener of this.#listeners) {
      void Promise.try(() => listener({ type: 'status', ...status })).catch(() =>
        this.#report('listener_failed'),
      );
    }
  }

  #end(end: SessionEnd): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#clearSweep();
    this.#lifecycle?.stop();
    this.#port.stop(); // the session is over (a pending QR login settles `stopped`)
    try {
      this.#o.onEnd(end);
    } catch {
      this.#report('end_failed');
    }
  }

  #scheduleSweep(): void {
    if (this.#stopping || this.#ended) return;
    this.#sweep = this.#scheduler.setTimeout(() => {
      this.#notice(this.#o.ingress.sweep(), 'sweep_failed');
      this.#scheduleSweep();
    }, this.#o.sweepEveryMs ?? DEFAULT_SWEEP_EVERY_MS);
  }

  #clearSweep(): void {
    if (this.#sweep !== null) this.#scheduler.clearTimeout(this.#sweep);
    this.#sweep = null;
  }

  #notice(promise: Promise<void>, code = 'send_notice_failed'): void {
    promise.catch(() => this.#report(code));
  }

  #isoNow(): string | null {
    try {
      return new Date(this.#deps.wall()).toISOString();
    } catch {
      return null; // the consumer uses its own receive time
    }
  }

  #report(code: string): void {
    try {
      this.#o.onError?.(code);
    } catch {
      // diagnostics must not break the session
    }
  }
}
