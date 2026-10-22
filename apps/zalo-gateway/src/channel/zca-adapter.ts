// The zca-js MessagingChannel of one Zalo account (invariants 4-7, ADR 0001) over ZcaPort, built ONLY
// inside createQueuedChannel: no send bypasses the per-account queue (invariant 6).
// • Send: await `sendStarted` (≤ START_BUDGET of sendTimeoutMs, session still up) or send nothing;
//   such a begin is undone with `sendFailed` unless a newer attempt of the command began. Then ONE
//   sendText: msgId → `sendCompleted`, throw → `sendFailed` + `unknown` (never retried). No msgId
//   stays `sent` (1(a)). The queue's timeout race stalls the lane for good; a late msgId still
//   reaches the correlator. Notice failures never rewrite a result. Quotes: `quote_unsupported`
//   (zca-js needs the whole quoted message, the command has only its id).
// • Inputs feed the Ingress; session events drive SessionLifecycle. Catch-up asks both thread types.
// • stop() and every end: socket off, `drain()`, a final status; `onEnd` once after the drain.
//   Only stable codes leave: never text, phone numbers, cookies or QR images (invariant 7).
import {
  sessionStatusSchema,
  toUtcInstant,
  type AccountScope,
  type InboundEventListener,
  type MessagingChannel,
  type SendCommand,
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
import { identity, type PendingSend, type SentIds } from './origin.js';
import { resolveSendLimits } from './send-limits.js';
import {
  createQueuedChannel,
  failed,
  type QueuedChannel,
  type SendQueueDeps,
  type SendQueueOptions,
  type UserLookup,
} from './send-queue.js';
import {
  ZcaPort,
  ZcaPortError,
  type ZcaInputs,
  type ZcaPortEvent,
  type ZcaSdkFactory,
} from './zca-port.js';

export const DEFAULT_SWEEP_EVERY_MS = 10_000;
/** Share of sendTimeoutMs that `sendStarted` may take; the rest is left to the SDK call. */
export const START_BUDGET = 1 / 3;
/** Least time between two `input_failed` catch-ups; more triggers collapse into one follow-up. */
export const CATCH_UP_EVERY_MS = 5_000;

export type ZcaIngress = ZcaInputs &
  Pick<Ingress, 'sendStarted' | 'sendCompleted' | 'sendFailed' | 'sweep' | 'drain'>;
type PortFatal = Extract<ZcaPortEvent, { type: 'fatal' }>['code'];
export type SessionEnd =
  | LifecycleOutcome
  | { kind: 'terminal'; reason: 'qr_declined' | 'qr_expired'; closeCode: null }
  | { kind: 'restart'; reason: PortFatal | 'login_failed'; closeCode: null };

export interface ZcaChannelOptions {
  ingress: ZcaIngress;
  /** Saved login info; only a rejection by Zalo falls back to QR (else `restart`, kept as is). */
  credentials?: ZaloCredentials | null;
  /** New login info after a QR login: must persist before resolving (a rejection is fatal). */
  onCredentials: (credentials: ZaloCredentials) => unknown;
  /** QR shown / cleared, for the owner's connect screen (a rejection is fatal). Never logged. */
  onQr?: (event: Extract<ZcaPortEvent, { type: 'qr' | 'qr_cleared' }>) => unknown;
  /** Once, after the drain: the child exits (`terminal`: the supervisor waits for the owner). */
  onEnd: (end: SessionEnd) => void;
  onError?: (code: string) => void; // stable codes only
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

class ZcaAdapter implements MessagingChannel, UserLookup<never> {
  readonly kind = 'zalo_personal' as const;
  readonly #o: ZcaChannelOptions;
  readonly #deps: SendQueueDeps;
  readonly #startBudgetMs: number;
  readonly #port: ZcaPort;
  readonly #scheduler: Scheduler;
  readonly #listeners = new Set<InboundEventListener>();
  /** externalMessageId → its latest attempt: a late undo never cancels a newer attempt's begin. */
  readonly #attempts = new Map<string, number>();
  #attempt = 0;
  #account: AccountScope | null = null;
  #lifecycle: SessionLifecycle | null = null;
  #final: SessionStatus | null = null;
  #down: Promise<void> | null = null; // stop or end: socket off, ingress drained
  #ended = false;
  #sweep: unknown = null;
  #lastCatchUp = -Infinity;
  #catchUpTimer: unknown = null;

  constructor(options: ZcaChannelOptions, deps: SendQueueDeps, startBudgetMs: number) {
    this.#o = options;
    this.#deps = deps;
    this.#startBudgetMs = startBudgetMs;
    this.#scheduler = options.scheduler ?? systemScheduler;
    const onEvent = (event: ZcaPortEvent) => this.#onPortEvent(event);
    const { ingress: inputs, sdk } = options;
    this.#port = new ZcaPort({ inputs, onEvent, sdk, now: deps.wall, clock: deps.now });
  }

  async start(account: AccountScope): Promise<void> {
    if (this.#lifecycle) throw new ZcaPortError('already_started');
    this.#account = account; // validated by the queue and again by the lifecycle
    this.#lifecycle = new SessionLifecycle({
      account,
      requestHistory: () => this.#requestHistory(),
      report: (status) => this.#publish(status),
      end: (outcome) => this.#end(outcome, true),
      now: this.#deps.wall,
      monotonicNow: this.#deps.now,
      scheduler: this.#scheduler,
      onError: () => this.#report('lifecycle_error'),
    });
    this.#lifecycle.begin();
    try {
      await this.#login();
      this.#port.start();
    } catch (err) {
      const code = err instanceof ZcaPortError ? err.code : 'start_failed';
      // Declined or expired QR: terminal, the supervisor waits for the owner (no QR loop).
      const owner = code === 'qr_declined' || code === 'qr_expired';
      if (!this.#down) {
        this.#end(owner ? { kind: 'terminal', reason: code, closeCode: null } : LOGIN_FAILED);
      }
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
        // Transient (network, HTTP): restart with backoff, the saved session is probably fine.
        const code = err instanceof ZcaPortError ? err.code : null;
        if (code !== 'invalid_credentials' && code !== 'credentials_rejected') throw err;
        this.#report('saved_login_rejected');
      }
    }
    await this.#port.loginQR();
  }

  stop(): Promise<void> {
    if (!this.#ended) this.#finalStatus('stopped'); // an end already has its final status
    return this.#shutdown();
  }

  onEvent(listener: InboundEventListener): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  status(): SessionStatus | null {
    return this.#final ?? this.#lifecycle?.current() ?? null;
  }

  findUser = () => Promise.reject(new ZcaPortError('unsupported'));
  downloadMedia = () => Promise.reject(new ZcaPortError('unsupported'));

  async send(command: SendCommand): Promise<SendResult> {
    if (!this.#live()) return failed(command, 'not_connected', true);
    if (command.quoteMsgId !== null) return failed(command, 'quote_unsupported', false);
    const send = identity(command);
    const begun = await this.#begin(send);
    if (begun !== 'ok') return failed(command, begun, true);
    const at = this.#deps.wall();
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
    const { tenantId, channelAccountId, externalMessageId } = command;
    const { externalEventId = null, cliMsgId = null } = ids;
    const scope = { tenantId, channelAccountId, externalMessageId };
    return { status: 'sent', ...scope, externalEventId, cliMsgId, sentAt: toUtcInstant(at) };
  }

  /** 'ok' once begin ran within the budget and the session is still up: the SDK may be called. */
  async #begin(send: PendingSend): Promise<'ok' | 'temporary' | 'not_connected'> {
    const id = send.externalMessageId;
    const attempt = ++this.#attempt;
    this.#attempts.set(id, attempt);
    const latest = () => this.#attempts.get(id) === attempt;
    const t0 = this.#deps.now();
    const started = this.#o.ingress.sendStarted(send);
    const abort = new AbortController();
    const budget = Promise.try(() => this.#deps.sleep(this.#startBudgetMs, abort.signal));
    const no = () => false;
    const ok = await Promise.race([started.then(() => true, no), budget.then(no, no)]);
    abort.abort();
    // Timers fire late, never early: the monotonic check also catches a late budget timer.
    const inTime = ok && this.#deps.now() - t0 <= this.#startBudgetMs;
    const result = !inTime ? 'temporary' : this.#live() ? 'ok' : 'not_connected';
    // Not sent: undo a begin that ran (now or later), unless a newer attempt began since.
    if (result !== 'ok')
      void started.then(() => latest() && this.#notice(this.#o.ingress.sendFailed(send)), no);
    void started.finally(() => latest() && this.#attempts.delete(id)).catch(no);
    return result;
  }

  #live(): boolean {
    return !this.#down && !this.#ended && this.status()?.state === 'connected';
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
        // The ingress refused an input (sticky: its onFatal exits the child): ask again (#129).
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

  /** At most one request pair per CATCH_UP_EVERY_MS; triggers in between share one follow-up. */
  #catchUp(): void {
    if (this.#catchUpTimer !== null || this.#down) return;
    const wait = this.#lastCatchUp + CATCH_UP_EVERY_MS - this.#deps.now();
    if (wait > 0) {
      this.#catchUpTimer = this.#scheduler.setTimeout(() => {
        this.#catchUpTimer = null;
        this.#catchUp();
      }, wait);
      return;
    }
    this.#lastCatchUp = this.#deps.now();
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

  /** Socket off, timers cleared, then the ingress drained; shared by stop() and every end. */
  #shutdown(): Promise<void> {
    this.#down ??= (async () => {
      for (const t of [this.#sweep, this.#catchUpTimer])
        if (t !== null) this.#scheduler.clearTimeout(t);
      this.#port.stop(); // no input after this point (a pending QR login settles `stopped`)
      this.#lifecycle?.stop();
      // Held echoes out, every earlier entry durable; on failure the stream redelivers.
      await this.#o.ingress.drain().catch(() => this.#report('drain_failed'));
    })();
    return this.#down;
  }

  /** `reported`: the lifecycle already published its final status (close, probe, deadlines). */
  #end(end: SessionEnd, reported = false): void {
    if (this.#ended) return;
    this.#ended = true;
    if (!reported) this.#finalStatus(end.reason);
    void this.#shutdown()
      .then(() => this.#o.onEnd(end))
      .catch(() => this.#report('end_failed'));
  }

  /** Once, unless the lifecycle reported its own end: the queue and health views see the drop. */
  #finalStatus(reason: string): void {
    const account = this.#account;
    const last = this.#lifecycle?.current();
    if (this.#final || !account) return;
    this.#final = sessionStatusSchema.parse({
      ...{ tenantId: account.tenantId, channelAccountId: account.channelAccountId, reason },
      ...{ state: 'disconnected', selfUid: last?.selfUid ?? null, closeCode: null },
      lastProbeAt: last?.lastProbeAt ?? null,
      at: toUtcInstant(this.#deps.wall()),
    });
    this.#publish(this.#final);
  }

  #scheduleSweep(): void {
    if (this.#down) return;
    this.#sweep = this.#scheduler.setTimeout(() => {
      this.#sweep = null;
      // Re-armed only once this sweep settled: sweeps never pile up in a backed-up ingress.
      void this.#o.ingress
        .sweep()
        .catch(() => this.#report('sweep_failed'))
        .finally(() => this.#scheduleSweep());
    }, this.#o.sweepEveryMs ?? DEFAULT_SWEEP_EVERY_MS);
  }

  #notice(promise: Promise<void>): void {
    promise.catch(() => this.#report('send_notice_failed'));
  }

  #report(code: string): void {
    try {
      this.#o.onError?.(code);
    } catch {
      // diagnostics must not break the session
    }
  }
}

const LOGIN_FAILED: SessionEnd = { kind: 'restart', reason: 'login_failed', closeCode: null };
