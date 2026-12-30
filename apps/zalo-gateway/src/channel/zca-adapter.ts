// The zca-js MessagingChannel of one Zalo account (invariants 4-7, ADR 0001) over ZcaPort, built ONLY
// inside createQueuedChannel: no send bypasses the per-account queue (invariant 6).
// • Send: await `sendStarted` (≤ START_BUDGET of sendTimeoutMs, session still up) or send nothing;
//   such a begin is undone with `sendFailed` unless a newer attempt of the command began. Then ONE
//   sendText: msgId → `sendCompleted`, throw → `sendFailed` + `unknown` (never retried; a code in
//   send-failure.ts's verified table is `blocked`/`invalid_recipient`). No msgId
//   stays `sent` (1(a)). The queue's timeout race stalls the lane for good; a late msgId still
//   reaches the correlator. Notice failures never rewrite a result. Quotes: `quote_unsupported`
//   (zca-js needs the whole quoted message, the command has only its id).
// • Inputs feed the Ingress; session events drive SessionLifecycle. stop() and every end: socket
//   off, `drain()`, a final status, `onEnd` once. Only stable codes leave (invariant 7).
// • Media: media.ts, only for this account's references and only while the session runs (the
//   account is unbound at stop() and every end); outside the send lane and its quota.
// • Profile (S15-09): `getProfile(uid)` = zca `getUserInfo` through the port, parsed by profile.ts,
//   only on a live session and only from the queue's profile lane (its own hourly window).
// • Contacts (S15-15c) and one group's history (S15-15d) share one job slot (`busy`); the history
//   goes through the Ingress like `old_messages` (raw first, delivery `history`, no push).
import {
  MAX_SEND_IMAGE_BYTES,
  phoneLookupRequestSchema,
  SEND_IMAGE_MIME_TYPES,
  sendCommandSchema,
  sessionStatusSchema,
  toUtcInstant,
  zaloSendMediaKey,
  type AccountScope,
  type InboundEventListener,
  type MediaDownload,
  type MediaDownloadOptions,
  type MediaRef,
  type MessagingChannel,
  type PhoneLookupRequest,
  type PhoneLookupResult,
  type SendCommand,
  type SendImageMimeType,
  type SendResult,
  type SessionStatus,
} from '@spamkt/shared';
import { createHash } from 'node:crypto';
import type { ZaloCredentials } from '../session/credentials-schema.js';
import {
  SessionLifecycle,
  systemScheduler,
  type LifecycleOutcome,
  type Scheduler,
} from '../session/lifecycle.js';
import { convertSync, syncBatchSchema } from './sync-convert.js';
import type { SyncDiag } from './sync-diag.js';
import { collectContacts, GROUP_HISTORY_COUNT, type ContactSnapshot } from './contacts.js';
import { IngressError, type Ingress } from './ingest.js';
import { downloadMedia, type MediaFetch } from './media.js';
import { classifySendFailure } from './send-failure.js';
import { DEFAULT_HOLD_MS, identity, type PendingSend, type SentIds } from './origin.js';
import {
  parseZaloProfile,
  parseZaloProfiles,
  type UidProfile,
  type ZaloProfile,
} from './profile.js';
import { MAX_TIMER_MS, resolveSendLimits } from './send-limits.js';
import {
  createQueuedChannel,
  failed,
  type QueuedChannel,
  type SendQueueDeps,
  type ProfileSource,
  type SendQueueOptions,
  type VerificationSink,
  type VerificationText,
} from './send-queue.js';
import {
  THREAD,
  ZcaPort,
  ZcaPortError,
  type ZcaInputs,
  type ZcaPortEvent,
  type ZcaSdkFactory,
} from './zca-port.js';

export const DEFAULT_SWEEP_EVERY_MS = 10_000;
export const START_BUDGET = 1 / 3; // of sendTimeoutMs for `sendStarted`; the rest: the SDK call
export const CATCH_UP_EVERY_MS = 5_000; // between `input_failed` catch-ups (then one follow-up)
// 20,000 aliases and 5,000 groups are about 300 calls, 1 s apart.
export const CONTACT_COLLECT_TIMEOUT_MS = 20 * 60_000; // below the supervisor's 22-minute IPC wait
export const GROUP_HISTORY_TIMEOUT_MS = 60_000; // the SDK call only; the durable write is awaited

export type ZcaIngress = ZcaInputs &
  Pick<Ingress, 'sendStarted' | 'sendCompleted' | 'sendFailed' | 'sweep' | 'drain'>;
type Refusal = 'temporary' | 'not_connected' | 'invalid_command'; // nothing was sent
type PortFatal = Extract<ZcaPortEvent, { type: 'fatal' }>['code'];
export type SessionEnd =
  | LifecycleOutcome
  | { kind: 'terminal'; reason: 'qr_declined' | 'qr_expired' | 'self_uid_invalid'; closeCode: null }
  | { kind: 'restart'; reason: PortFatal | StartFailure; closeCode: null };
/** `listener_start_failed`: logged in, but the listener did not start (#129). */
type StartFailure = 'login_failed' | 'listener_start_failed';

export interface ZcaChannelOptions {
  ingress: ZcaIngress;
  credentials?: ZaloCredentials | null; // saved; only Zalo's rejection falls back to QR
  // After a QR login: forward credentials and the authenticated identity together.
  onCredentials: (login: Omit<Extract<ZcaPortEvent, { type: 'credentials' }>, 'type'>) => unknown;
  /** QR shown / cleared, for the owner's connect screen (a rejection is fatal). Never logged. */
  onQr?: (event: Extract<ZcaPortEvent, { type: 'qr' | 'qr_cleared' }>) => unknown;
  onEnd: (end: SessionEnd) => void; // once, after the drain: the child exits
  onError?: (code: string) => void; // stable codes only
  sdk?: ZcaSdkFactory;
  scheduler?: Scheduler;
  sweepEveryMs?: number;
  correlatorHoldMs?: number; // the EchoCorrelator's holdMs behind `ingress`
  fetchMedia?: MediaFetch; // default globalThis.fetch (tests inject a fake: no network)
  mediaTimeoutMs?: number; // 1 .. 2^31-1 (setTimeout's range); default DEFAULT_MEDIA_TIMEOUT_MS
  /** Reads one staged outbound image from Redis by zaloSendMediaKey(tenant, account, message). */
  readMedia?: (key: string) => Promise<Uint8Array | null>;
  /** Drops the staged image once its bytes have been verified; retries stage it again. */
  deleteMedia?: (key: string) => Promise<void>;
  verifiedRefusals?: ReadonlyMap<number, 'blocked' | 'invalid_recipient'>; // tests only; default VERIFIED_REFUSALS
}

/** One request's worth of a phone sync, already durable. */
export interface SyncProgress {
  partitions: string[];
  done: number;
  total: number;
  messages: number;
  skips: Record<string, number>;
}
export interface SyncResume {
  /** Conversations an earlier attempt already stored. */
  skip?: readonly string[];
  onProgress?: (progress: SyncProgress) => void;
}
export interface SyncMessagesCounts {
  diag?: SyncDiag;
  conversations: number;
  messages: number;
  ingested: number;
  skipped: number;
  errors: number;
  types: Record<string, number>;
}
export type ZcaChannel = QueuedChannel & {
  contacts(): Promise<ContactSnapshot>;
  pullGroupHistory(groupId: string): Promise<number>;
  syncMessages(days: number, ingest: boolean, resume?: SyncResume): Promise<SyncMessagesCounts>;
};
/** The account's channel: the zca adapter inside its own per-account send queue. */
export function createZcaChannel(
  options: ZcaChannelOptions,
  deps: SendQueueDeps,
  queue: SendQueueOptions = {},
): ZcaChannel {
  const { sendTimeoutMs } = resolveSendLimits(queue.limits);
  // A send outliving the hold would see its early echo emitted as other_device (origin.ts).
  if (!(sendTimeoutMs < (options.correlatorHoldMs ?? DEFAULT_HOLD_MS))) {
    throw new RangeError('sendTimeoutMs must be shorter than the correlator holdMs');
  }
  const media = options.mediaTimeoutMs;
  if (
    media !== undefined &&
    !(Number.isSafeInteger(media) && media >= 1 && media <= MAX_TIMER_MS)
  ) {
    throw new RangeError('mediaTimeoutMs must be an integer in [1, 2^31-1]');
  }
  const budget = Math.floor(sendTimeoutMs * START_BUDGET);
  const adapter = new ZcaAdapter(options, deps, budget);
  const queued = createQueuedChannel(() => adapter, deps, queue);
  // A quote is a property of the command: refused before the queue (no slot, no state), so it
  // never comes back retryable (`not_connected`) first.
  const send = async (command: SendCommand): Promise<SendResult> =>
    command.quoteMsgId != null
      ? failed(sendCommandSchema.parse(command), 'quote_unsupported', false)
      : queued.send(command);
  return {
    ...queued,
    send,
    contacts: () => adapter.contacts(),
    pullGroupHistory: (groupId) => adapter.pullGroupHistory(groupId),
    syncMessages: (days, ingest, resume) => adapter.syncMessages(days, ingest, resume),
  };
}

class ZcaAdapter implements MessagingChannel, ProfileSource, VerificationSink {
  readonly kind = 'zalo_personal' as const;
  readonly #o: ZcaChannelOptions;
  readonly #deps: SendQueueDeps;
  readonly #startBudgetMs: number;
  readonly #port: ZcaPort;
  readonly #scheduler: Scheduler;
  readonly #listeners = new Set<InboundEventListener>();
  /** externalMessageId → its latest attempt: a late undo never cancels a newer attempt's begin. */
  readonly #attempts = new Map<string, number>();
  #credentialsReady: Promise<unknown> | null = null;
  #attempt = 0;
  #account: AccountScope | null = null;
  #lifecycle: SessionLifecycle | null = null;
  #final: SessionStatus | null = null;
  #down: Promise<void> | null = null; // stop or end: socket off, ingress drained
  #ended = false;
  #sweep: unknown = null;
  #lastCatchUp = -Infinity;
  #groupDue = false; // the next lifecycle history request is a catch-up: ask 'group' too
  #catchUpTimer: unknown = null;
  #contactJob: Promise<unknown> | null = null; // the one contact collection or group history running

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
    let reason: StartFailure = 'login_failed';
    try {
      await this.#login();
      await this.#credentialsReady; // QR identity must be accepted before any provider IO
      if (this.#down) throw new ZcaPortError('stopped');
      reason = 'listener_start_failed';
      this.#port.start();
    } catch (err) {
      const code = err instanceof ZcaPortError ? err.code : 'start_failed';
      if (code === 'stopped') throw err; // the worker already owns this planned/refused shutdown
      // Declined or expired QR: terminal, the supervisor waits for the owner (no QR loop).
      const owner = code === 'qr_declined' || code === 'qr_expired' || code === 'self_uid_invalid';
      const end: SessionEnd = owner
        ? { kind: 'terminal', reason: code, closeCode: null }
        : { kind: 'restart', reason, closeCode: null };
      if (!this.#down) this.#end(end);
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
    if (!this.#credentialsReady) throw new ZcaPortError('credentials_invalid');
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
  /** Private raw adapter: the public channel exposes this only through its lookup lane. */
  async lookup(raw: PhoneLookupRequest): Promise<PhoneLookupResult> {
    const request = phoneLookupRequestSchema.parse(raw);
    if (!this.#live()) return { ...request, status: 'not_connected' };
    // The queue already checked scope; keep the SDK boundary bound to this adapter too.
    if (
      request.tenantId !== this.#account?.tenantId ||
      request.channelAccountId !== this.#account.channelAccountId
    ) {
      throw new Error('lookup request is for another account');
    }
    return { ...request, ...(await this.#port.findUser(request.phone.slice(1))) };
  }
  /** zca `getUserInfo` (S15-09), only on a live session; runs inside the queue's profile lane. */
  async getProfile(uid: string): Promise<ZaloProfile | null> {
    if (!this.#live()) throw new ZcaPortError('not_connected');
    return parseZaloProfile(await this.#port.getUserInfo(uid), uid);
  }
  /** S29-01: the batch form of `getProfile`; an unreadable answer is an error, never "nobody". */
  async getProfiles(uids: string[]): Promise<UidProfile[]> {
    if (!this.#live()) throw new ZcaPortError('not_connected');
    const found = parseZaloProfiles(await this.#port.getUserInfo(uids), uids);
    if (found === null) throw new ZcaPortError('profile_failed');
    return found;
  }
  async contacts(): Promise<ContactSnapshot> {
    if (!this.#live()) throw new ZcaPortError('not_connected');
    if (this.#contactJob) throw new ZcaPortError('busy');
    let finished = false;
    const deadline = Promise.withResolvers<never>();
    const timer = this.#scheduler.setTimeout(() => {
      finished = true;
      deadline.reject(new ZcaPortError('contacts_failed'));
    }, CONTACT_COLLECT_TIMEOUT_MS);
    const sleep = async (ms: number) => {
      // An expired SDK call may resolve later: stop before any further provider call.
      if (finished) throw new ZcaPortError('stopped');
      await new Promise<void>((resolve) => void this.#scheduler.setTimeout(resolve, ms));
      if (finished) throw new ZcaPortError('stopped');
    };
    const run: Promise<ContactSnapshot> = Promise.race([
      collectContacts(this.#port, { sleep }),
      deadline.promise,
    ]).finally(() => {
      finished = true;
      this.#scheduler.clearTimeout(timer);
      if (this.#contactJob === run) this.#contactJob = null;
    });
    this.#contactJob = run;
    return run;
  }
  /**
   * Pages of getCloudMessage up to GROUP_HISTORY_COUNT (zca-js 2.4.0; the old endpoint is gone), then every
   * message through `Ingress.history` with the group thread type: resolves with the item count only
   * once all are durable (invariant 4); any failure is `group_history_failed`, nothing acknowledged.
   */
  async pullGroupHistory(groupId: string): Promise<number> {
    if (!this.#live()) throw new ZcaPortError('not_connected');
    if (this.#contactJob) throw new ZcaPortError('busy');
    const run: Promise<number> = this.#groupHistory(groupId).finally(() => {
      if (this.#contactJob === run) this.#contactJob = null;
    });
    this.#contactJob = run;
    return run;
  }
  async #groupHistory(groupId: string): Promise<number> {
    const deadline = Promise.withResolvers<never>();
    const timer = this.#scheduler.setTimeout(
      () => deadline.reject(new ZcaPortError('group_history_failed')),
      GROUP_HISTORY_TIMEOUT_MS,
    );
    let raw: unknown;
    try {
      raw = await Promise.race([
        this.#port.groupHistory(groupId, GROUP_HISTORY_COUNT),
        deadline.promise,
      ]);
    } finally {
      this.#scheduler.clearTimeout(timer);
    }
    const msgs = (raw as { groupMsgs?: unknown } | null | undefined)?.groupMsgs;
    if (!Array.isArray(msgs)) throw new ZcaPortError('group_history_failed');
    try {
      await this.#o.ingress.history(msgs, THREAD.group);
    } catch {
      throw new ZcaPortError('group_history_failed');
    }
    return msgs.length;
  }
  /** One phone sync into the durable ingress (shares the contact job slot). Counts only. */
  async syncMessages(
    days: number,
    ingest: boolean,
    resume: SyncResume = {},
  ): Promise<SyncMessagesCounts> {
    if (!this.#live()) throw new ZcaPortError('not_connected');
    if (this.#contactJob) throw new ZcaPortError('busy');
    const run = this.#syncMessages(days, ingest, resume).finally(() => {
      if (this.#contactJob === run) this.#contactJob = null;
    });
    this.#contactJob = run;
    return run;
  }
  async #syncMessages(
    days: number,
    ingest: boolean,
    { skip, onProgress }: SyncResume,
  ): Promise<SyncMessagesCounts> {
    const from = this.#deps.wall() - days * 86_400_000;
    const sum: SyncMessagesCounts = {
      conversations: 0,
      messages: 0,
      ingested: 0,
      skipped: 0,
      errors: 0,
      types: {},
    };
    const store = async (raw: unknown, selfUid: string) => {
      const conv = convertSync(raw, selfUid);
      if (ingest) {
        if (conv.user.length) await this.#o.ingress.history(conv.user, THREAD.user);
        if (conv.group.length) await this.#o.ingress.history(conv.group, THREAD.group);
        sum.ingested += conv.user.length + conv.group.length;
      }
      sum.conversations += conv.conversations;
      sum.messages += conv.messages;
      sum.skipped += conv.skipped;
      sum.errors += conv.errors;
      for (const [type, n] of Object.entries(conv.types))
        sum.types[type] = (sum.types[type] ?? 0) + n;
      const batch = syncBatchSchema.safeParse(raw);
      if (batch.success) {
        onProgress?.({ ...batch.data, messages: conv.messages, skips: conv.skips });
      }
    };
    const { diag } = await this.#port.syncMessages(from, store, skip);
    return { ...sum, ...(diag ? { diag } : {}) };
  }
  resolveStickerImage(stickerId: number): Promise<string | null> {
    return this.#port.getStickerImageUrl(stickerId);
  }
  downloadMedia(ref: MediaRef, options?: MediaDownloadOptions): Promise<MediaDownload> {
    const { fetchMedia = globalThis.fetch, mediaTimeoutMs: timeoutMs } = this.#o;
    const deps = { account: this.#account, fetch: fetchMedia, scheduler: this.#scheduler };
    return downloadMedia(ref, options, { ...deps, timeoutMs });
  }

  async send(command: SendCommand): Promise<SendResult> {
    if (!this.#live()) return failed(command, 'not_connected', true);
    const content = command.content;
    let image: { bytes: Uint8Array; mimeType: SendImageMimeType; caption?: string } | undefined;
    if (content.type === 'image') {
      if (!(SEND_IMAGE_MIME_TYPES as readonly string[]).includes(content.mimeType))
        return failed(command, 'invalid_command', false);
      const key = zaloSendMediaKey(
        command.tenantId,
        command.channelAccountId,
        command.externalMessageId,
      );
      let bytes: Uint8Array | null;
      try {
        bytes = this.#o.readMedia ? await this.#o.readMedia(key) : null;
      } catch {
        bytes = null;
      }
      if (
        bytes === null ||
        bytes.byteLength !== content.sizeBytes ||
        bytes.byteLength === 0 ||
        bytes.byteLength > MAX_SEND_IMAGE_BYTES
      )
        return failed(command, 'temporary', true); // nothing reached the provider; core re-stages
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== content.sha256) return failed(command, 'temporary', true);
      try {
        await this.#o.deleteMedia?.(key);
      } catch {
        // Best effort: the key still expires at TTL.
      }
      image = {
        bytes,
        mimeType: content.mimeType,
        ...(content.caption === undefined ? {} : { caption: content.caption }),
      };
    }
    const send = identity(command);
    const begun = await this.#begin(send);
    if (begun !== 'ok') return failed(command, begun, begun !== 'invalid_command');
    const at = this.#deps.wall();
    let ids: SentIds;
    try {
      ids = image
        ? await this.#port.sendImage(
            image.bytes,
            image.mimeType,
            command.threadId,
            command.threadType,
            image.caption,
          )
        : await this.#port.sendText(
            command.content.type === 'text' ? command.content.text : '',
            command.threadId,
            command.threadType,
          );
    } catch (err) {
      this.#notice(this.#o.ingress.sendFailed(send));
      const sdkCode = err instanceof ZcaPortError ? err.sdkCode : undefined;
      // Nothing was posted: the core stages the image again and retries.
      if (err instanceof ZcaPortError && err.code === 'upload_failed')
        return failed(command, 'temporary', true, sdkCode);
      // Only `send_failed` comes from the SDK call itself; the others refuse before it.
      const ambiguous = !(err instanceof ZcaPortError) || err.code === 'send_failed';
      if (!ambiguous) return failed(command, 'not_connected', true);
      const error = classifySendFailure(sdkCode, this.#o.verifiedRefusals);
      return failed(command, error, false, sdkCode);
    }
    // Not awaited: a failing ingress must neither delay nor rewrite a send that happened.
    this.#notice(this.#o.ingress.sendCompleted(send, ids));
    const { tenantId, channelAccountId, externalMessageId } = command;
    const { externalEventId = null, cliMsgId = null } = ids;
    const scope = { tenantId, channelAccountId, externalMessageId };
    return { status: 'sent', ...scope, externalEventId, cliMsgId, sentAt: toUtcInstant(at) };
  }

  /**
   * A portal code (S11-04b): ONE sendText of the already rendered template, outside the echo
   * correlator (no begin/complete notices). Its echo is an ordinary `other_device` message, whose
   * digits the ingress masks before the raw append (S11-04a). The SDK's error never leaves.
   */
  async sendVerification(v: VerificationText): Promise<SendResult> {
    const { tenantId, channelAccountId, requestId: externalMessageId } = v;
    const scope = { tenantId, channelAccountId, externalMessageId };
    if (!this.#live()) return failed(scope, 'not_connected', true);
    const at = this.#deps.wall();
    let ids: SentIds;
    try {
      ids = await this.#port.sendText(v.text, v.uid, 'user');
    } catch (err) {
      const sdkCode = err instanceof ZcaPortError ? err.sdkCode : undefined;
      const ambiguous = !(err instanceof ZcaPortError) || err.code === 'send_failed';
      if (!ambiguous) return failed(scope, 'not_connected', true);
      const error = classifySendFailure(sdkCode, this.#o.verifiedRefusals);
      return failed(scope, error, false, sdkCode);
    }
    const { externalEventId = null, cliMsgId = null } = ids;
    return { status: 'sent', ...scope, externalEventId, cliMsgId, sentAt: toUtcInstant(at) };
  }

  /** 'ok' once begin ran within the budget and the session is still up: the SDK may be called. */
  async #begin(send: PendingSend): Promise<'ok' | Refusal> {
    const id = send.externalMessageId;
    const attempt = ++this.#attempt;
    this.#attempts.set(id, attempt);
    const latest = () => this.#attempts.get(id) === attempt;
    const t0 = this.#deps.now();
    const started = this.#o.ingress.sendStarted(send);
    const abort = new AbortController();
    const budget = Promise.try(() => this.#deps.sleep(this.#startBudgetMs, abort.signal));
    const no = () => false;
    // Refused: a bug of this command (permanent) or a sticky ingress failure (the child exits:
    // retry after its restart). No answer within the budget: temporary.
    const refused = (err: unknown): Refusal =>
      err instanceof IngressError && PERMANENT.includes(err.code)
        ? 'invalid_command'
        : 'not_connected';
    const late = (): Refusal => 'temporary';
    const first = await Promise.race([
      started.then(() => 'ok' as const, refused),
      budget.then(late, late),
    ]);
    abort.abort();
    // Timers fire late, never early: the monotonic check also catches a late budget timer.
    const overdue = first === 'ok' && this.#deps.now() - t0 > this.#startBudgetMs;
    const result =
      first !== 'ok' ? first : overdue ? 'temporary' : this.#live() ? 'ok' : 'not_connected';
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
        this.#credentialsReady = Promise.try(() =>
          this.#o.onCredentials({
            credentials: event.credentials,
            selfUid: event.selfUid,
            displayName: event.displayName,
          }),
        );
        this.#credentialsReady.catch(() => undefined); // observed until start awaits acceptance
        return;
      case 'connected':
        this.#groupDue = true; // the lifecycle's catch-up after every connection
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

  // Probe (spike rule 2): 'user' only; catch-up (after `connected`, `group`): 'group' too. Each on
  // its own; throws (probe failed) only if none went out. A failed group request is retried next.
  #requestHistory(group = this.#groupDue): void {
    this.#groupDue = false;
    let sent = 0;
    for (const type of group ? (['user', 'group'] as const) : (['user'] as const)) {
      try {
        this.#port.requestHistory(type);
        sent++;
      } catch {
        this.#report('history_failed');
        if (type === 'group') this.#groupDue = true;
      }
    }
    if (sent === 0) throw new ZcaPortError('history_failed');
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
    // Reported per request; when nothing went out, the next connection catches up anyway.
    void Promise.try(() => this.#requestHistory(true)).catch(() => undefined);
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
    this.#account = null; // no media download once stopped or ended (#finalStatus ran before)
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

  /** Diagnostics never break the session: a failing onError is dropped. */
  #report(code: string): void {
    void Promise.try(() => this.#o.onError?.(code)).catch(() => undefined);
  }
}

const PERMANENT: readonly string[] = ['invalid_send', 'scope_mismatch'];
