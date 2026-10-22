// The zca-js 2.2.0 session transport (invariant 5, ADR 0001): the ONLY module that imports zca-js
// (ESLint enforces it). It turns one account's SDK session into plain, payload-free events and the
// Ingress inputs (ingest.ts); the session child (later in S0-10) wires it to SessionLifecycle, the
// IPC and the send queue (g9). Nothing constructs it yet.
// • The SDK is reached only through an injected factory (tests: a fake, never the network).
//   Always `selfListen: true` (phone replies arrive as self messages), SDK logging and update
//   checks off (the SDK would log QR events, display names and responses).
// • Login: saved credentials (validated first), or QR. A QR is reported with its expiry; an expired
//   or declined QR is renewed (the SDK waits forever otherwise), a scan clears it. The scanner's
//   name and avatar are never read. New login info is reported as validated `credentials`.
// • Listener: message, undo, old_messages (history) and the auxiliary events go to the inputs as
//   received; connected / disconnected / closed carry only the close code, so the child exits on an
//   abnormal close (spike rule 1); `history` is reported after each old_messages batch so the
//   liveness probe (`requestHistory`, spike rule 2) sees the answer. `cipher_key`, `typing` and
//   `upload_attachment` are never subscribed.
// • `sendText` returns the provider ids for echo correlation in either order (spike rule 3).
// • Errors are ZcaPortError with a stable code; SDK messages, QR images, cookies and payloads never
//   appear in an error or event text (invariant 7).
import { LoginQRCallbackEventType, ThreadType, Zalo, type Credentials } from 'zca-js';
import type { SendCommand } from '@spamkt/shared';
import { AUXILIARY_EVENTS, type AuxiliaryEvent } from './ingest-types.js';
import type { SentIds } from './origin.js';
import { credentialsSchema, type ZaloCredentials } from '../session/credentials-schema.js';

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
      code: 'listener_error' | 'input_failed' | 'qr_invalid' | 'credentials_invalid';
    };

export type ZcaPortErrorCode =
  | 'invalid_credentials' // saved credentials fail the schema: never sent to the SDK
  | 'login_failed'
  | 'qr_failed'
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
}

const THREAD = { user: ThreadType.User, group: ThreadType.Group } as const;
const closeCode = (code: unknown) => (Number.isInteger(code) ? (code as number) : null);

export class ZcaPort {
  readonly #o: Required<Omit<ZcaPortOptions, 'sdk'>>;
  readonly #client: ZcaClient;
  #api: ZcaApi | null = null;
  #loggingIn = false;
  #stopped = false;
  #started = false;
  #abortQr: (() => unknown) | null = null;

  constructor(options: ZcaPortOptions) {
    const { inputs, onEvent } = options;
    this.#o = { inputs, onEvent, language: options.language ?? 'vi', now: options.now ?? Date.now };
    this.#client = (options.sdk ?? zcaSdk)(SDK_OPTIONS);
  }

  /** Logs in with saved credentials; throws ZcaPortError (the child falls back to QR). */
  loginSaved(credentials: ZaloCredentials): Promise<void> {
    const parsed = credentialsSchema.safeParse(credentials);
    if (!parsed.success) return Promise.reject(new ZcaPortError('invalid_credentials'));
    return this.#login('login_failed', () => this.#client.login(parsed.data as Credentials));
  }

  /** Logs in by QR: `qr` / `qr_cleared` / `credentials` events until it resolves or stop(). */
  loginQR(): Promise<void> {
    return this.#login('qr_failed', () =>
      this.#client.loginQR({ language: this.#o.language }, (event) => this.#qr(event)),
    );
  }

  /** Subscribes the listener and opens the socket. */
  start(): void {
    const l = this.#ready().listener;
    if (this.#started) throw new ZcaPortError('already_started');
    this.#started = true;
    const on = (event: string, handler: (...args: unknown[]) => void) =>
      l.on(event, (...args: unknown[]) => {
        if (!this.#stopped) handler(...args);
      });
    on('connected', () => this.#emit({ type: 'connected' }));
    on('disconnected', (code) => this.#emit({ type: 'disconnected', closeCode: closeCode(code) }));
    on('closed', (code) => this.#emit({ type: 'closed', closeCode: closeCode(code) }));
    on('error', () => this.#emit({ type: 'error', code: 'listener_error' })); // SDK text dropped
    on('message', (m) => this.#input(() => this.#o.inputs.message(m)));
    on('undo', (u) => this.#input(() => this.#o.inputs.undo(u)));
    on('old_messages', (batch, threadType) => {
      this.#input(() => this.#o.inputs.history(batch, threadType));
      this.#emit({ type: 'history' });
    });
    for (const name of AUXILIARY_EVENTS) {
      on(name, (payload, ...rest) =>
        this.#input(() => this.#o.inputs.auxiliary(name, payload, ...rest)),
      );
    }
    try {
      l.start({ retryOnClose: true }); // as verified in the spike; an abnormal close still ends it
    } catch {
      throw new ZcaPortError('start_failed');
    }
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
    return { externalEventId: valid && String(id) !== '' ? String(id) : null, cliMsgId: null };
  }

  /** Stops the socket, drops every handler and aborts a pending QR. Idempotent. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    const abort = this.#abortQr;
    this.#abortQr = null;
    for (const step of [() => abort?.(), () => this.#api?.listener.stop()]) {
      try {
        step();
      } catch {
        // cleanup goes on; nothing of the SDK error is kept
      }
    }
    try {
      this.#api?.listener.removeAllListeners();
    } catch {
      // as above
    }
    this.#api = null;
  }

  async #login(code: ZcaPortErrorCode, run: () => Promise<ZcaApi>): Promise<void> {
    if (this.#stopped) throw new ZcaPortError('stopped');
    if (this.#api || this.#loggingIn) throw new ZcaPortError('already_logged_in');
    this.#loggingIn = true;
    let api: ZcaApi;
    try {
      api = await run();
    } catch {
      throw new ZcaPortError(this.#stopped ? 'stopped' : code);
    } finally {
      this.#loggingIn = false;
      this.#abortQr = null;
    }
    if (this.#stopped) {
      try {
        api.listener.stop();
      } catch {
        // never started; nothing to keep
      }
      throw new ZcaPortError('stopped');
    }
    this.#api = api;
  }

  #qr(event: QrEvent): void {
    if (this.#stopped) return;
    this.#abortQr = event.actions?.abort ?? this.#abortQr;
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
        return void renew();
      case LoginQRCallbackEventType.QRCodeDeclined:
        this.#emit({ type: 'qr_cleared', reason: 'declined' });
        return void renew();
      case LoginQRCallbackEventType.QRCodeScanned:
        return void this.#emit({ type: 'qr_cleared', reason: 'scanned' }); // name/avatar unread
      case LoginQRCallbackEventType.GotLoginInfo: {
        const data = { ...(event.data as object), language: this.#o.language };
        const parsed = credentialsSchema.safeParse(data);
        return void this.#emit(
          parsed.success
            ? { type: 'credentials', credentials: parsed.data }
            : { type: 'error', code: 'credentials_invalid' },
        );
      }
    }
  }

  #ready(): ZcaApi {
    if (this.#stopped) throw new ZcaPortError('stopped');
    if (!this.#api) throw new ZcaPortError('not_logged_in');
    return this.#api;
  }

  #emit(event: ZcaPortEvent): void {
    try {
      const result = this.#o.onEvent(event);
      if (result instanceof Promise) result.catch(() => undefined);
    } catch {
      // the handler's own failure is its business; the SDK callback must not throw
    }
  }

  #input(call: () => unknown): void {
    const failed = () => this.#emit({ type: 'error', code: 'input_failed' });
    try {
      const result = call();
      if (result instanceof Promise) result.catch(failed);
    } catch {
      failed();
    }
  }
}
