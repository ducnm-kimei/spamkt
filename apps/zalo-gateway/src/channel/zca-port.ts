// The zca-js 2.2.0 session transport (invariant 5, ADR 0001): the ONLY gateway module that imports
// zca-js (ESLint keeps it inside the gateway; zca-port.test.ts keeps it in this file). It turns one account's SDK session into plain, payload-free events and the
// Ingress inputs (ingest.ts); the session child (later in S0-10) wires it to SessionLifecycle, the
// IPC and the send queue (g9). Nothing constructs it yet.
// • The SDK is reached only through an injected factory (tests: a fake, never the network).
//   Always `selfListen: true` (phone replies arrive as self messages), SDK logging and update
//   checks off (the SDK would log QR events, display names and responses).
// • Login: saved credentials (validated first), or QR. A QR is reported with its expiry; an expired
//   or declined QR is renewed (the SDK waits forever otherwise), a scan clears it. The scanner's
//   name and avatar are never read. A declined QR ends the login (`qr_declined`, the owner said
//   no); an expired one is renewed at most `maxQrRenewals` times (default 5), then `qr_expired`. New login info is reported as validated `credentials` only
//   once the login it came from succeeded. stop() settles a pending login with `stopped` at once
//   and aborts the SDK's QR loop (the latest abort action, or the next QR event's).
// • Listener: message, undo, old_messages (history) and the auxiliary events go to the inputs as
//   received; connected / disconnected / closed carry only the close code, so the child exits on an
//   abnormal close (spike rule 1); `history` is reported after each old_messages batch so the
//   liveness probe (`requestHistory`, spike rule 2) sees the answer. `cipher_key`, `typing` and
//   `upload_attachment` are never subscribed. The socket starts with `retryOnClose: false`: zca-js
//   cannot cancel its own reconnect after stop(), and every close ends the session anyway (the
//   child exits and is restarted, spike rule 1). After stop() only a no-op `error` handler stays,
//   so a late socket error never throws ERR_UNHANDLED_ERROR.
// • `history` is reported only once its old_messages batch is durably ingested (the Ingress
//   resolves at its barrier); a failed ingest is `history_failed`, so the catch-up/probe is never
//   confirmed by a batch that was lost (invariant 4).
// • `sendText` returns the provider msgId for echo correlation in either order (spike rule 3).
//   zca-js 2.2.0 sets `clientId: Date.now()` inside sendMessage and neither accepts nor returns
//   it, so `cliMsgId` is always null: correlation relies on msgId alone.
// • Errors are ZcaPortError with a stable code; SDK messages, QR images, cookies and payloads never
//   appear in an error or event text (invariant 7).
import { LoginQRCallbackEventType, ThreadType, Zalo, type Credentials } from 'zca-js';
import type { SendCommand } from '@spamkt/shared';
import { AUXILIARY_EVENTS, type AuxiliaryEvent } from './ingest-types.js';
import type { SentIds } from './origin.js';
import { credentialsSchema, type ZaloCredentials } from '../session/credentials-schema.js';
import { toCloseCode } from '../session/lifecycle.js';

/** zca-js 2.2.0 renews nothing by itself: its QR expires 100 s after generation (loginQR.js). */
export const ZCA_QR_TTL_MS = 100_000;
export const QR_EVENT = LoginQRCallbackEventType;

/** The SDK options this port always uses. */
export const SDK_OPTIONS = { selfListen: true, checkUpdate: false, logging: false } as const;

/** The parts of zca-js this port uses, structurally, so tests inject a fake. */
export interface ZcaListener {
  on(event: string, handler: (...args: unknown[]) => void): unknown;
  start(options: { retryOnClose: boolean }): void;
  stop(): void;
  removeAllListeners(): unknown;
  requestOldMessages(threadType: ThreadType, lastMsgId?: string | null): void;
}
export interface ZcaApi {
  readonly listener: ZcaListener;
  sendMessage(
    text: string,
    threadId: string,
    type: ThreadType,
  ): Promise<{ message: { msgId: number | string } | null }>;
}
export interface QrEvent {
  type: LoginQRCallbackEventType;
  data: unknown;
  actions: { retry?: () => unknown; abort?: () => unknown } | null;
}
export interface ZcaClient {
  login(credentials: Credentials): Promise<ZcaApi>;
  loginQR(options: { language: string }, callback: (event: QrEvent) => unknown): Promise<ZcaApi>;
}
export type ZcaSdkFactory = (options: typeof SDK_OPTIONS) => ZcaClient;

/** The real SDK. zca-js's typed EventEmitter is narrower than ZcaListener's string events. */
export const zcaSdk: ZcaSdkFactory = (options) => new Zalo(options) as unknown as ZcaClient;

/** What the listener feeds: an Ingress is one. Returned promises are observed here. */
export interface ZcaInputs {
  message(payload: unknown): unknown;
  undo(payload: unknown): unknown;
  history(batch: unknown, threadType: unknown): unknown;
  auxiliary(listener: AuxiliaryEvent, payload: unknown, ...rest: unknown[]): unknown;
}

export type ZcaPortEvent =
  | { type: 'qr'; image: string; expiresAt: string }
  | { type: 'qr_cleared'; reason: 'expired' | 'scanned' | 'declined' }
  | { type: 'credentials'; credentials: ZaloCredentials }
  | { type: 'connected' }
  | { type: 'history' }
  | { type: 'disconnected' | 'closed'; closeCode: number | null }
  | {
      type: 'error';
      code:
        'listener_error' | 'input_failed' | 'history_failed' | 'qr_invalid' | 'credentials_invalid';
    };

export type ZcaPortErrorCode =
  | 'invalid_credentials' // saved credentials fail the schema: never sent to the SDK
  | 'login_failed'
  | 'qr_failed'
  | 'qr_declined' // the owner declined on the phone: not renewed
  | 'qr_expired' // expired after maxQrRenewals renewals
  | 'not_logged_in'
  | 'already_logged_in'
  | 'already_started'
  | 'start_failed'
  | 'stopped'
  | 'history_failed'
  | 'send_failed';

export class ZcaPortError extends Error {
  override readonly name = 'ZcaPortError';
  constructor(readonly code: ZcaPortErrorCode) {
    super(code); // a stable code, never SDK text
  }
}

export interface ZcaPortOptions {
  inputs: ZcaInputs;
  onEvent: (event: ZcaPortEvent) => unknown;
  sdk?: ZcaSdkFactory;
  language?: string;
  now?: () => number; // wall clock (epoch ms) for a QR's expiry
  maxQrRenewals?: number; // expired QRs renewed per login (default DEFAULT_MAX_QR_RENEWALS)
}

export const DEFAULT_MAX_QR_RENEWALS = 5;

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as { then?: unknown } | null | undefined)?.then === 'function';
const THREAD = { user: ThreadType.User, group: ThreadType.Group } as const;
const quietly = (step: () => unknown) => {
  try {
    step();
  } catch {
    // cleanup goes on; nothing of the SDK error is kept
  }
};

export class ZcaPort {
  readonly #o: Required<Omit<ZcaPortOptions, 'sdk'>>;
  readonly #client: ZcaClient;
  #api: ZcaApi | null = null;
  #loggingIn = false;
  #stopped = false;
  #started = false;
  #abortQr: (() => unknown) | null = null;
  #cancelLogin: ((code: ZcaPortErrorCode) => void) | null = null;
  #qrRenewals = 0;
  #loginInfo: ZcaPortEvent | null = null; // `credentials` (or its error), emitted on success only

  constructor(options: ZcaPortOptions) {
    const { inputs, onEvent } = options;
    this.#o = {
      inputs,
      onEvent,
      language: options.language ?? 'vi',
      now: options.now ?? Date.now,
      maxQrRenewals: options.maxQrRenewals ?? DEFAULT_MAX_QR_RENEWALS,
    };
    this.#client = (options.sdk ?? zcaSdk)(SDK_OPTIONS);
  }

  /** Logs in with saved credentials; throws ZcaPortError (the child falls back to QR). */
  loginSaved(credentials: ZaloCredentials): Promise<void> {
    const parsed = credentialsSchema.safeParse(credentials);
    if (!parsed.success) return Promise.reject(new ZcaPortError('invalid_credentials'));
    return this.#login('login_failed', () => this.#client.login(parsed.data as Credentials));
  }

  /** Logs in by QR: `qr` / `qr_cleared` events, then `credentials` once logged in. */
  loginQR(): Promise<void> {
    return this.#login('qr_failed', () =>
      this.#client.loginQR({ language: this.#o.language }, (event) => this.#qr(event)),
    );
  }

  /** Subscribes the listener and opens the socket; after `start_failed` it may be called again. */
  start(): void {
    const l = this.#ready().listener;
    if (this.#started) throw new ZcaPortError('already_started');
    const on = (event: string, handler: (...args: unknown[]) => void) =>
      l.on(event, (...args: unknown[]) => {
        if (!this.#stopped) handler(...args);
      });
    on('connected', () => this.#emit({ type: 'connected' }));
    on('disconnected', (c) => this.#emit({ type: 'disconnected', closeCode: toCloseCode(c) }));
    on('closed', (c) => this.#emit({ type: 'closed', closeCode: toCloseCode(c) }));
    on('error', () => this.#emit({ type: 'error', code: 'listener_error' })); // SDK text dropped
    on('message', (m) => this.#input(() => this.#o.inputs.message(m)));
    on('undo', (u) => this.#input(() => this.#o.inputs.undo(u)));
    on('old_messages', (batch, threadType) =>
      this.#input(
        () => this.#o.inputs.history(batch, threadType),
        'history_failed',
        () => this.#emit({ type: 'history' }), // only once the batch is durable
      ),
    );
    for (const name of AUXILIARY_EVENTS) {
      on(name, (payload, ...rest) =>
        this.#input(() => this.#o.inputs.auxiliary(name, payload, ...rest)),
      );
    }
    try {
      l.start({ retryOnClose: false });
    } catch {
      this.#detach(l);
      throw new ZcaPortError('start_failed');
    }
    this.#started = true;
  }

  /** Catch-up and the liveness probe: the answer arrives as `history` (old_messages). */
  requestHistory(threadType: SendCommand['threadType'] = 'user', lastMsgId?: string): void {
    const api = this.#ready();
    try {
      api.listener.requestOldMessages(THREAD[threadType], lastMsgId ?? null);
    } catch {
      throw new ZcaPortError('history_failed');
    }
  }

  /** One text send; the caller (send queue, g9) has already reserved quota and called sendStarted. */
  async sendText(
    text: string,
    threadId: string,
    threadType: SendCommand['threadType'],
  ): Promise<SentIds> {
    const api = this.#ready();
    let id: unknown;
    try {
      id = (await api.sendMessage(text, threadId, THREAD[threadType])).message?.msgId;
    } catch {
      throw new ZcaPortError('send_failed');
    }
    const valid = (typeof id === 'number' && Number.isSafeInteger(id)) || typeof id === 'string';
    // cliMsgId: zca-js 2.2.0 keeps its clientId to itself (see the header).
    return { externalEventId: valid && String(id) !== '' ? String(id) : null, cliMsgId: null };
  }

  /** Stops the socket, drops the data handlers and settles a pending login. Idempotent. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    const abort = this.#abortQr;
    this.#abortQr = null;
    quietly(() => abort?.());
    this.#cancelLogin?.('stopped');
    const listener = this.#api?.listener;
    if (listener) {
      quietly(() => listener.stop());
      this.#detach(listener);
    }
    this.#api = null;
  }

  /** Every handler off, then a no-op `error` sink: zca-js may still emit one from a closing socket. */
  #detach(listener: ZcaListener): void {
    quietly(() => listener.removeAllListeners());
    quietly(() => listener.on('error', () => undefined));
  }

  async #login(code: ZcaPortErrorCode, run: () => Promise<ZcaApi>): Promise<void> {
    if (this.#stopped) throw new ZcaPortError('stopped');
    if (this.#api || this.#loggingIn) throw new ZcaPortError('already_logged_in');
    this.#loggingIn = true;
    this.#loginInfo = null;
    this.#qrRenewals = 0;
    const cancelled = Promise.withResolvers<never>();
    this.#cancelLogin = (end) => cancelled.reject(new ZcaPortError(end));
    // Settled by the SDK or by #cancelLogin, whichever first. An API resolved after a cancel never
    // started its listener (no socket), so there is nothing to close.
    const pending = new Promise<ZcaApi>((resolve) => resolve(run()));
    pending.catch(() => undefined);
    let api: ZcaApi;
    try {
      api = await Promise.race([pending, cancelled.promise]);
    } catch (err) {
      throw err instanceof ZcaPortError ? err : new ZcaPortError(this.#stopped ? 'stopped' : code);
    } finally {
      this.#loggingIn = false;
      this.#cancelLogin = null;
      this.#abortQr = null;
    }
    if (this.#stopped) throw new ZcaPortError('stopped');
    this.#api = api;
    const info = this.#loginInfo;
    this.#loginInfo = null;
    if (info) this.#emit(info);
  }

  #qr(event: QrEvent): void {
    if (this.#stopped) return void quietly(() => event.actions?.abort?.()); // e.g. a renewed QR
    this.#abortQr = event.actions?.abort ?? this.#abortQr; // the latest QR's: a renew replaces it
    const renew = () => event.actions?.retry?.();
    switch (event.type) {
      case LoginQRCallbackEventType.QRCodeGenerated: {
        const image = (event.data as { image?: unknown } | null)?.image;
        if (typeof image !== 'string')
          return void this.#emit({ type: 'error', code: 'qr_invalid' });
        const expiresAt = new Date(this.#o.now() + ZCA_QR_TTL_MS).toISOString();
        return void this.#emit({ type: 'qr', image, expiresAt });
      }
      case LoginQRCallbackEventType.QRCodeExpired:
        this.#emit({ type: 'qr_cleared', reason: 'expired' });
        if (this.#qrRenewals++ < this.#o.maxQrRenewals) return void renew();
        return this.#endQr('qr_expired');
      case LoginQRCallbackEventType.QRCodeDeclined:
        this.#emit({ type: 'qr_cleared', reason: 'declined' });
        return this.#endQr('qr_declined');
      case LoginQRCallbackEventType.QRCodeScanned:
        return void this.#emit({ type: 'qr_cleared', reason: 'scanned' }); // name/avatar unread
      case LoginQRCallbackEventType.GotLoginInfo: {
        const data = { ...(event.data as object), language: this.#o.language };
        const parsed = credentialsSchema.safeParse(data);
        this.#loginInfo = parsed.success
          ? { type: 'credentials', credentials: parsed.data }
          : { type: 'error', code: 'credentials_invalid' };
        return;
      }
    }
  }

  /** Ends a QR login: aborts the SDK's loop and settles the login with `code` even if it does not. */
  #endQr(code: ZcaPortErrorCode): void {
    const abort = this.#abortQr;
    this.#abortQr = null;
    this.#cancelLogin?.(code);
    quietly(() => abort?.());
  }

  #ready(): ZcaApi {
    if (this.#stopped) throw new ZcaPortError('stopped');
    if (!this.#api) throw new ZcaPortError('not_logged_in');
    return this.#api;
  }

  #emit(event: ZcaPortEvent): void {
    if (this.#stopped) return; // e.g. an ingest settling after stop()
    try {
      const result = this.#o.onEvent(event);
      if (isThenable(result)) Promise.resolve(result).catch(() => undefined);
    } catch {
      // the handler's own failure is its business; the SDK callback must not throw
    }
  }

  /** Calls an input; any thenable it returns is observed (never an unhandled rejection). */
  #input(
    call: () => unknown,
    code: 'input_failed' | 'history_failed' = 'input_failed',
    done?: () => void,
  ): void {
    const failed = () => this.#emit({ type: 'error', code });
    let result: unknown;
    try {
      result = call();
    } catch {
      return failed();
    }
    if (isThenable(result)) Promise.resolve(result).then(() => done?.(), failed);
    else done?.();
  }
}
