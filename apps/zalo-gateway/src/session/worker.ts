// One Zalo account's session child (ADR 0001, invariants 4-7): raw recovery BEFORE the session
// opens (#127), durable ingress, the queued zca channel; IPC validated and scoped both ways. Liveness
// follows durability (`history` only once durable). Exit kinds, the most severe wins: `restart`
// (probe, 1006, sticky fault, start failure), `terminal` (3000/3003, QR declined/expired), `blocked`
// (by origin: scope, a GatewayConfigError, an AccountScopeError of the start payload; any other
// ZodError, i.e. runtime data, restarts). Shutdown, bounded by shutdownTimeoutMs: intake closed,
// queued sends refused unsent, in-flight ones settle (ambiguous = `unknown`, never resent), drain,
// flush, one final status, exit. Every status (the adapter's, probe heartbeats included, and the
// final one) goes to the account stream for the core (`event_type=status`, in admit order with the
// raw/message entries) and over IPC to the supervisor; the final one before the writer closes.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  phoneLookupResultSchema,
  sessionStatusSchema,
  type InboundMessage,
  type PhoneLookupResult,
  type SendCommand,
  type SendResult,
  type SessionStatus,
  type ZaloProfileAnswer,
} from '@spamkt/shared';
import { type EntryContext, Ingress } from '../channel/ingest.js';
import { EchoCorrelator } from '../channel/origin.js';
import { StreamTrimmer, type TrimClient, type TrimResult } from '../channel/stream-trim.js';
import { RawConsumer, type RawStreamClient } from '../channel/raw-consumer.js';
import { resolveSendLimits, systemClock, type QuotaSnapshot } from '../channel/send-limits.js';
import type { SendLimits } from '../channel/send-limits.js';
import { AccountScopeError, failed, LookupRejectedError } from '../channel/send-queue.js';
import type { SendQueueDeps } from '../channel/send-queue.js';
import { createZcaChannel, type ZcaChannel } from '../channel/zca-adapter.js';
import { ZcaPortError, type ZcaSdkFactory } from '../channel/zca-port.js';
import { createStickerEnricher, createStickerResolver } from '../channel/sticker.js';
import { GatewayConfigError } from '../config.js';
import { EventStreamWriter, StreamWriteError, type StreamClient } from '../stream.js';
import * as ipc from './ipc.js';
import { systemScheduler, type Scheduler } from './lifecycle.js';

// For the supervisor (h2): 1 is also Node's crash code; `terminal`/`blocked` never auto-restart.
export const CHILD_EXIT = { stopped: 0, restart: 1, terminal: 64, blocked: 78 } as const;
export type ExitKind = keyof typeof CHILD_EXIT;
const SEVERITY: Record<ExitKind, number> = { stopped: 0, restart: 1, terminal: 2, blocked: 3 };
export const QUOTA_TIMEOUT_MS = 10_000; // < sendTimeoutMs, whose own bound comes later
export const SHUTDOWN_TIMEOUT_MS = 120_000; // > sendTimeoutMs + the writer's worst flush
export const TRIM_WARNING_EVERY_MS = 3_600_000;
export const EXIT_GRACE_MS = 1_000; // the final IPC posts' minimum time, past the deadline too
/** The final status says `streamed` only if its stream write resolved within this (< grace). */
export const FINAL_STREAM_WAIT_MS = 500;

export type WorkerStore = {
  stream: StreamClient;
  raw: RawStreamClient;
  trim: TrimClient;
  trimAgeMs: number;
  deadPinMaxMs: number;
  /** One staged outbound image (zaloSendMediaKey), or null when absent/expired. */
  readMedia(key: string): Promise<Uint8Array | null>;
  /** Removes one staged image after the adapter verified its bytes. */
  deleteMedia(key: string): Promise<void>;
  close(): Promise<void>;
};

export interface WorkerDeps {
  scope: ipc.IpcScope; // trusted: from the supervisor's fork arguments (two UUIDs, no secret)
  post: (message: ipc.ChildMessage) => Promise<void>; // resolves once handed to the IPC channel
  exit: (code: number) => void;
  open: () => Promise<WorkerStore>; // reads the config: GatewayConfigError blocks
  onTrimmed?: (reason: TrimResult['reason'], count: number) => unknown;
  onError?: (code: string) => void; // stable lower_snake codes only
  time?: SendQueueDeps;
  scheduler?: Scheduler;
  sdk?: ZcaSdkFactory; // tests: a fake, never real Zalo
  shutdownTimeoutMs?: number;
}

const systemTime: SendQueueDeps = {
  ...systemClock,
  random: Math.random,
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
};
type Start = Extract<ipc.SupervisorMessage, { type: 'start' }>;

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
  #trimmer: StreamTrimmer | null = null;
  #lastTrimWarning = -Infinity;
  #blockedTrimCount = 0;
  #channel: ZcaChannel | null = null;
  readonly #sends = new Map<string, { command: SendCommand; done: Promise<void> }>();
  readonly #begun = new Set<string>(); // externalMessageIds whose provider call may have started
  readonly #answered: ipc.AnsweredRequests<SendResult>; // a re-delivered send gets the same answer
  readonly #quota: ipc.PendingRequests; // quota requests, their resolvers and deadlines
  readonly #outbox = new Set<Promise<void>>();
  #identity: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  #selfUid: string | null = null;
  #qrShown = false;
  #final = false; // a final status was posted
  #end: { kind: ExitKind; reason: string | null } | null = null; // reason null: already reported
  #down: Promise<void> | null = null;

  constructor(deps: WorkerDeps) {
    this.#d = deps;
    this.#time = deps.time ?? systemTime;
    this.#scheduler = deps.scheduler ?? systemScheduler;
    this.#answered = new ipc.AnsweredRequests(this.#time.now);
    this.#quota = new ipc.PendingRequests(this.#time.now, this.#scheduler);
  }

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
    else if (m.type === 'verify_send') void this.#verify(m);
    else if (m.type === 'profile_request') void this.#profile(m.requestId, m.uid);
    else if (m.type === 'lookup_request') void this.#lookup(m);
    else if (m.type === 'contacts_sync') void this.#contacts(m.requestId);
    else if (m.type === 'group_history') void this.#groupHistory(m.requestId, m.groupId);
    else if (m.type === 'sync_messages')
      void this.#syncMessages(m.requestId, m.days, m.ingest, m.skip);
    else if (m.type === 'quota_ack') {
      void Promise.try(() => this.#quota.settle(m)).catch(() => this.#report('quota_uncorrelated'));
    } else if (m.type === 'credentials_saved') {
      this.#identity?.resolve();
    } else if (m.type === 'credentials_refused') {
      if (this.#phase === 'starting' || this.#phase === 'running')
        void this.#finish('terminal', 'account_mismatch');
    } else void this.stop();
  }

  stop(): Promise<void> {
    return this.#finish('stopped', null);
  }

  async #start(m: Start): Promise<void> {
    if (this.#phase !== 'idle') return this.#report('start_refused'); // started or stopping
    this.#phase = 'starting';
    try {
      const limits = resolveSendLimits();
      const opening = this.#d.open();
      this.#opening = opening.catch(() => undefined);
      const store = (this.#store = await opening);
      if (this.#down) return;
      const { account } = m;
      this.#selfUid = account.selfUid ?? null;
      const currentSelfUid = () => this.#selfUid;
      // The retry sleep, deadline clock and jitter come from the injected time (the tests' fake clock;
      // in production `systemTime` is performance.now / node:timers/promises / Math.random, the
      // writer's own defaults). The admission stall `timer` stays on its real default on purpose.
      const writer = (this.#writer = new EventStreamWriter(store.stream, account, {
        sleep: (ms) => this.#time.sleep(ms),
        clock: () => this.#time.now(),
        random: () => this.#time.random(),
      }));
      const { now: monotonicNow } = this.#time;
      const { sendTimeoutMs } = limits;
      let enrichMessage:
        ((message: InboundMessage) => Promise<InboundMessage> | undefined) | undefined;
      const ingress = (this.#ingress = new Ingress({
        writer,
        correlator: new EchoCorrelator<EntryContext>({ monotonicNow, sendTimeoutMs }),
        scope: {
          ...this.#d.scope,
          get selfUid() {
            return currentSelfUid();
          },
        },
        onComplete: (raw) => this.#consumer?.complete(raw), // XACK once terminal
        onFatal: (err) => void this.#finish(...fault(err, 'ingest_failed')),
        onError: () => this.#report('complete_failed'),
        enrichMessage: (message) => enrichMessage?.(message),
      }));
      // The adapter notifies right before its provider call: from here a send may have reached Zalo.
      const started = ingress.sendStarted.bind(ingress);
      ingress.sendStarted = (send) => (this.#begun.add(send.externalMessageId), started(send));
      const consumer = (this.#consumer = new RawConsumer({
        ...{ client: store.raw, scope: account, ingress, writer },
        onFatal: () => void this.#finish('restart', 'raw_tail_failed'),
        onError: () => this.#report('raw_consumer_error'),
      }));
      await consumer.recover(); // what a dead child left, before any new input
      if (this.#down) return;
      consumer.start();
      this.#trimmer = new StreamTrimmer({
        client: store.trim,
        channelAccountId: this.#d.scope.channelAccountId,
        minAgeMs: store.trimAgeMs,
        deadPinMaxMs: store.deadPinMaxMs,
        scheduler: this.#scheduler,
        onError: (code) => this.#report(code),
        onTrimmed: (r) => {
          if (r.trimmed > 0) return this.#d.onTrimmed?.('ok', r.trimmed);
          const blocked = r.minId === '0-0' || !['ok', 'no_stream'].includes(r.reason);
          if (blocked) {
            this.#blockedTrimCount++;
            const now = this.#time.now();
            if (now - this.#lastTrimWarning >= TRIM_WARNING_EVERY_MS) {
              this.#lastTrimWarning = now;
              const count = this.#blockedTrimCount;
              this.#blockedTrimCount = 0;
              return this.#d.onTrimmed?.(r.reason === 'ok' ? 'zero_bound' : r.reason, count);
            }
          }
          return undefined;
        },
      });
      this.#trimmer.start();
      const channel = (this.#channel = this.#createChannel(m, ingress, limits));
      const resolveStickerImage = channel.resolveStickerImage?.bind(channel);
      if (resolveStickerImage) {
        const resolve = createStickerResolver({
          getImageUrl: resolveStickerImage,
          onSkipped: () => this.#report('sticker_skipped'),
        });
        enrichMessage = createStickerEnricher(resolve);
      }
      await channel.start(account);
      if (!this.#down) this.#phase = 'running';
    } catch (err) {
      // Every start failure ends the child (unless stopping); the channel's onEnd may refine it.
      if (!this.#down) void this.#finish(...fault(err, 'start_failed'));
    }
  }

  #createChannel(m: Start, ingress: Ingress, limits: SendLimits): ZcaChannel {
    const scope = this.#d.scope;
    const channel = createZcaChannel(
      {
        ingress,
        credentials: m.credentials,
        // To the supervisor, which encrypts and stores them (h2); a failed hand-over is fatal.
        onCredentials: (login) => {
          if (m.account.selfUid != null && m.account.selfUid !== login.selfUid) {
            void this.#finish('terminal', 'account_mismatch');
            throw new ZcaPortError('stopped'); // no save, no listener, no foreign input
          }
          this.#selfUid = m.account.selfUid ?? login.selfUid;
          const accepted = (this.#identity = Promise.withResolvers<void>());
          accepted.promise.catch(() => undefined);
          return this.#post({ type: 'credentials', ...scope, ...login }).then(
            () => accepted.promise,
          );
        },
        onQr: (event) => {
          this.#qrShown = event.type === 'qr';
          return this.#post({ ...event, ...scope });
        },
        onEnd: (end) => void this.#finish(end.kind === 'terminal' ? 'terminal' : 'restart', null),
        onError: (code) => this.#report(code),
        sdk: this.#d.sdk,
        scheduler: this.#scheduler,
        readMedia: (key) =>
          this.#store === null ? Promise.resolve(null) : this.#store.readMedia(key),
        deleteMedia: (key) =>
          this.#store === null ? Promise.resolve() : this.#store.deleteMedia(key),
      },
      this.#time,
      {
        limits,
        quota: { initial: m.quota ?? undefined, reserve: (lists, at) => this.#reserve(lists, at) },
        // A call outliving its timeout after our own shutdown began is that shutdown's, not a fault.
        onStall: () => void (this.#down || this.#finish('restart', 'send_stalled')),
      },
    );
    channel.onEvent((event) => {
      if (event.type !== 'status' || this.#end?.reason === 'account_mismatch') return;
      if (event.state === 'connected') this.#clearQr('scanned');
      // Our close() makes the adapter say `stopped`: the worker's own reason replaces it.
      if (this.#down && event.reason === 'stopped' && this.#end?.reason) return;
      this.#final ||= this.#down !== null;
      void this.#status(event).catch(() => void this.#finish('restart', 'status_write_failed'));
    });
    return channel;
  }

  #send(requestId: string, command: SendCommand): void {
    const answered = this.#answered.get(requestId); // re-delivered: same answer, no second call
    if (answered) return this.#reply(requestId, answered);
    if (this.#sends.has(requestId)) return this.#report('duplicate_request'); // in flight
    if (this.#phase !== 'running' || !this.#channel) {
      return this.#reply(requestId, failed(command, 'not_connected', true)); // unsent
    }
    const done = this.#channel
      .send(command)
      .catch(() => failed(command, 'unknown', false)) // ambiguous: never retried
      .then((result) => {
        if (!this.#sends.delete(requestId)) return; // answered at the shutdown deadline
        this.#begun.delete(command.externalMessageId);
        this.#answered.set(requestId, result);
        this.#reply(requestId, result);
      });
    this.#sends.set(requestId, { command, done });
  }

  /** A portal code (S11-04b): one queued send, no echo correlation; the code never leaves `m`. */
  async #verify(m: Extract<ipc.SupervisorMessage, { type: 'verify_send' }>): Promise<void> {
    const id = { ...this.#d.scope, externalMessageId: m.requestId };
    const channel = this.#channel;
    if (this.#phase !== 'running' || !channel) {
      return this.#reply(m.requestId, failed(id, 'not_connected', true)); // unsent
    }
    const result = await channel
      .sendVerification({ ...this.#d.scope, requestId: m.requestId, uid: m.uid, code: m.code })
      .catch(() => failed(id, 'unknown', false)); // ambiguous: never retried
    this.#reply(m.requestId, result);
  }

  #reply(requestId: string, result: SendResult): void {
    void this.#post({ type: 'send_result', ...this.#d.scope, requestId, result });
  }

  async #profile(requestId: string, uid: string | string[]): Promise<void> {
    let reply: ZaloProfileAnswer;
    try {
      if (this.#phase !== 'running' || !this.#channel)
        throw new LookupRejectedError('not_connected');
      if (Array.isArray(uid)) {
        const found = await this.#channel.profiles(uid);
        reply = {
          status: 'batch',
          profiles: found.map(({ uid: id, profile }) => ({
            uid: id,
            reply: { status: 'found', ...profile },
          })),
        };
      } else {
        const profile = await this.#channel.profile(uid);
        reply = profile ? { status: 'found', ...profile } : { status: 'missing' };
      }
    } catch (err) {
      const code = err instanceof LookupRejectedError ? err.code : 'unavailable';
      reply = {
        status: 'error',
        code:
          code === 'rate_limited' ||
          code === 'not_connected' ||
          code === 'timeout' ||
          code === 'failed'
            ? code
            : 'unavailable',
      };
    }
    await this.#post({ type: 'profile_result', ...this.#d.scope, requestId, reply }).catch(
      () => undefined,
    );
  }

  /** S11-01b: the queued `findUser`; only typed outcomes leave, never SDK error text. */
  async #lookup(m: Extract<ipc.SupervisorMessage, { type: 'lookup_request' }>): Promise<void> {
    const { tenantId, channelAccountId, phone, requestId, generation, notAfter } = m;
    const request = { tenantId, channelAccountId, phone };
    let result: PhoneLookupResult = { ...request, status: 'not_connected' };
    try {
      if (this.#time.wall() >= notAfter) {
        result = { ...request, status: 'failed', reason: 'timeout' };
      } else if (this.#phase === 'running' && this.#channel) {
        const parsed = phoneLookupResultSchema.safeParse(
          await this.#channel.lookup(request, notAfter),
        );
        result = parsed.success
          ? parsed.data
          : { ...request, status: 'failed', reason: 'malformed_result' };
      }
    } catch {
      result = { ...request, status: 'failed', reason: 'provider_error' };
    }
    const reply = { type: 'lookup_result', ...this.#d.scope, requestId, generation } as const;
    await this.#post({ ...reply, result }).catch(() => undefined);
  }

  async #contacts(requestId: string): Promise<void> {
    let result: ipc.ContactsResult;
    try {
      if (this.#phase !== 'running' || !this.#channel) throw new ZcaPortError('not_connected');
      const parsed = ipc.contactSnapshotSchema.safeParse(await this.#channel.contacts());
      result = parsed.success
        ? { ok: true, snapshot: parsed.data }
        : { ok: false, code: 'contacts_failed' };
    } catch (err) {
      const code = err instanceof ZcaPortError ? err.code : null;
      result = {
        ok: false,
        code: code === 'not_connected' || code === 'busy' ? code : 'contacts_failed',
      };
    }
    await this.#post({ type: 'contacts_result', ...this.#d.scope, requestId, result }).catch(
      () => undefined,
    );
  }

  /** S15-15d: the channel's contact job slot keeps one collection or group history at a time. */
  async #groupHistory(requestId: string, groupId: string): Promise<void> {
    let result: ipc.GroupHistoryResult;
    try {
      if (this.#phase !== 'running' || !this.#channel) throw new ZcaPortError('not_connected');
      result = { ok: true, count: await this.#channel.pullGroupHistory(groupId) };
    } catch (err) {
      const code = err instanceof ZcaPortError ? err.code : null;
      result = {
        ok: false,
        code: code === 'not_connected' || code === 'busy' ? code : 'group_history_failed',
      };
    }
    await this.#post({ type: 'group_history_result', ...this.#d.scope, requestId, result }).catch(
      () => undefined,
    );
  }

  async #syncMessages(
    requestId: string,
    days: number,
    ingest: boolean,
    skip: readonly string[] = [],
  ): Promise<void> {
    let result: ipc.SyncMessagesResult;
    try {
      if (this.#phase !== 'running' || !this.#channel) throw new ZcaPortError('not_connected');
      result = {
        ok: true,
        ...(await this.#channel.syncMessages(days, ingest, {
          skip,
          onProgress: (progress) =>
            void this.#post({
              type: 'sync_progress',
              ...this.#d.scope,
              requestId,
              ...progress,
            }).catch(() => undefined),
        })),
      };
    } catch (err) {
      const known = err instanceof ZcaPortError ? err : null;
      const code = known?.code;
      result = {
        ok: false,
        code: (ipc.SYNC_FAILURE_CODES as readonly string[]).includes(code ?? '')
          ? (code as ipc.SyncFailureCode)
          : 'sync_messages_failed',
        ...(known?.sdkCode === undefined ? {} : { sdkCode: known.sdkCode }),
        ...(known?.diag ? { diag: known.diag } : {}),
      };
    }
    await this.#post({ type: 'sync_messages_result', ...this.#d.scope, requestId, result }).catch(
      () => undefined,
    );
  }

  // The queue calls the provider only once this resolves (`recorded`). `at`, its latest start, goes
  // unchanged: h2 records max(at, its now) after the skew check (no slot expires before the call).
  async #reserve(lists: readonly (keyof QuotaSnapshot)[], at: number): Promise<void> {
    if (this.#down) throw new Error('stopping');
    const kind = lists.includes('bulk')
      ? 'bulk'
      : lists.includes('lookups')
        ? 'lookup'
        : lists.includes('profiles')
          ? 'profile'
          : 'send';
    const { id, reply } = this.#quota.wait({ type: 'quota_ack', kind }, QUOTA_TIMEOUT_MS);
    const request = { type: 'quota_request', ...this.#d.scope, requestId: id, kind } as const;
    this.#post({ ...request, at: Math.ceil(at) }).catch(() => this.#quota.drop(id));
    const outcome = await reply.then(
      (ack) => (ack.type === 'quota_ack' ? ack.outcome : 'unavailable'),
      (err) => (err instanceof ipc.IpcError && err.code === 'IPC_TIMEOUT' ? 'timeout' : 'dropped'),
    );
    if (outcome === 'recorded') return;
    this.#report(`quota_${outcome}`);
    throw new Error(outcome);
  }

  /** The first end wins unless a later one is more severe (a drain fault never downgrades it). */
  #finish(kind: ExitKind, reason: string | null): Promise<void> {
    this.#identity?.reject(new ZcaPortError('stopped'));
    this.#identity = null;
    const end = this.#end;
    if (!end || SEVERITY[kind] > SEVERITY[end.kind]) this.#end = { kind, reason };
    else if (kind === end.kind && reason === null) end.reason = null; // the channel reported it
    return (this.#down ??= this.#shutdown());
  }

  #after(ms: number): Promise<true> {
    return new Promise((r) => void this.#scheduler.setTimeout(() => r(true), ms));
  }

  async #shutdown(): Promise<void> {
    this.#phase = 'stopping'; // intake closed
    const deadline = this.#after(this.#d.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS);
    const step = (run: () => Promise<unknown> | undefined, code: string) =>
      Promise.try(run).catch(() => this.#report(code));
    const flush = async () => {
      await this.#opening;
      if (this.#end?.reason === 'account_mismatch') {
        this.#final = true;
        await step(
          () =>
            this.#status(
              sessionStatusSchema.parse({
                ...this.#d.scope,
                state: 'qr_required',
                reason: 'account_mismatch',
                selfUid: this.#selfUid,
                closeCode: null,
                lastProbeAt: null,
                at: new Date(this.#time.wall()).toISOString(),
              }),
            ),
          'status_write_failed',
        );
      }
      await step(() => this.#channel?.close(), 'close_failed'); // queued refused; drained
      await Promise.all([...this.#sends.values()].map((s) => s.done));
      await step(() => this.#ingress?.drain(), 'drain_failed'); // send notices, held echoes
      await step(() => this.#trimmer?.stop(), 'trim_stop_failed');
      await step(() => this.#consumer?.stop(), 'raw_stop_failed'); // XACKs settled
      await step(() => this.#finalStatus(), 'status_write_failed'); // still streamed
      await step(() => this.#writer?.close(), 'writer_close_failed');
      await this.#store?.close();
      return false;
    };
    if (await Promise.race([flush(), deadline])) this.#report('shutdown_timeout');
    for (const [requestId, { command }] of this.#sends) {
      this.#sends.delete(requestId); // unknown only if the provider call may have started
      const begun = this.#begun.has(command.externalMessageId);
      this.#reply(requestId, failed(command, begun ? 'unknown' : 'not_connected', !begun));
    }
    this.#quota.dropAll(); // reservations still waiting: refused, nothing sent
    this.#clearQr('expired');
    // Flush timed out: one last try, the stream write too, bounded by the deadline and grace below.
    const last = Promise.try(() => this.#finalStatus()).catch(() =>
      this.#report('status_write_failed'),
    );
    this.#outbox.add(last);
    void last.finally(() => this.#outbox.delete(last));
    const grace = this.#after(EXIT_GRACE_MS);
    const posted = (async () => {
      while (this.#outbox.size > 0) await Promise.allSettled([...this.#outbox]);
    })();
    await Promise.race([posted, Promise.all([deadline, grace])]); // even if IPC is never read
    this.#d.exit(CHILD_EXIT[this.#end!.kind]);
  }

  /**
   * To the account stream (admitted now, so in call order with raw/message entries; waits instead
   * of `backpressure`) and to the supervisor, told whether the writer took it (`streamed`; false
   * also under backpressure: the supervisor's own end status may then repeat it, which the core
   * dedups). The IPC post does not wait for the stream write; a failed write still rejects.
   */
  async #status(status: SessionStatus): Promise<void> {
    const bound = sessionStatusSchema.parse({ ...status, selfUid: this.#selfUid });
    const streamed = this.#writer?.accepting === true;
    const written = this.#append(bound);
    const posted = this.#post({ type: 'status', ...this.#d.scope, status: bound, streamed });
    await Promise.all([written, posted]);
  }

  /** Admitted now (FIFO with raw/message entries); resolves once durable. None without a writer. */
  #append(status: SessionStatus): Promise<unknown> | undefined {
    const writer = this.#writer;
    const event = { type: 'status' as const, ...status };
    return writer?.admit(() => writer.appendEvent(event, null)).then((a) => a.written);
  }

  /** The end's status, once (unless the channel or account_mismatch already reported it). */
  #finalStatus(): Promise<void> | undefined {
    const { kind, reason } = this.#end!;
    if (reason === null || this.#final) return undefined;
    this.#final = true;
    const { lastProbeAt = null } = this.#channel?.status() ?? {};
    const selfUid = this.#selfUid;
    const state = kind === 'blocked' ? 'blocked' : 'disconnected';
    const at = new Date(this.#time.wall()).toISOString();
    const s = { ...this.#d.scope, state, reason, closeCode: null, selfUid, lastProbeAt, at };
    const status = sessionStatusSchema.parse(s);
    // `streamed` only once the write is durable (else the supervisor writes this end itself); the
    // exit waits for this post, its write included, within the deadline and grace.
    const written = this.#append(status);
    const durable = written?.then(
      () => true,
      () => false,
    );
    const late = this.#after(FINAL_STREAM_WAIT_MS).then(() => false);
    const posted = Promise.race([durable ?? false, late]).then((streamed) =>
      this.#post({ type: 'status', ...this.#d.scope, status, streamed }),
    );
    const tracked = Promise.allSettled([written, posted]).then(() => undefined);
    this.#outbox.add(tracked);
    void tracked.finally(() => this.#outbox.delete(tracked));
    return Promise.all([written, posted]).then(() => undefined);
  }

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

/**
 * Classified by origin. Scope and configuration faults block (a restart would only hit them again,
 * with another Zalo login): the writer's scope check, the gateway configuration, the start payload's
 * account scope (AccountScopeError). Everything else restarts, a ZodError included: past those
 * checks one only comes from runtime data (ingest/writer payloads).
 */
const fault = (err: unknown, otherwise: string): [ExitKind, string] =>
  err instanceof StreamWriteError && err.code === 'scope_mismatch'
    ? ['blocked', 'scope_mismatch']
    : err instanceof AccountScopeError
      ? ['blocked', err.reason]
      : err instanceof GatewayConfigError
        ? ['blocked', 'config_invalid']
        : ['restart', otherwise];
