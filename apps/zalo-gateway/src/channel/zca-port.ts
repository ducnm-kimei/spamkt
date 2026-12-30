// The zca-js 2.2.0 session transport (invariant 5, ADR 0001), the ONLY gateway module importing
// zca-js (zca-port.test.ts checks it): one account's SDK session as payload-free events and Ingress
// inputs. Not constructed yet; the session child wires it later in S0-10 (g9: the send queue).
// • SDK from an injected factory (tests: a fake), `selfListen: true`, logging and update checks off.
// • Login: saved credentials (validated first) or QR. A QR carries its expiry; a scan clears it
//   (only the display name is retained); declined ends the login (`qr_declined`); expired is renewed at most
//   `maxQrRenewals` times (`qr_expired`). `credentials` is reported once the login succeeded;
//   invalid login info fails it (`credentials_invalid`). stop() settles a pending login (`stopped`)
//   and aborts the current QR attempt (after a renewal: through that attempt's first event).
// • Inputs get message, undo, old_messages and auxiliary events as received; `history` only once
//   the batch is durable, else `history_failed` (invariant 4). Session events carry only the close
//   code (the child exits on a close, spike rule 1); `retryOnClose: false`, as zca-js cannot cancel
//   its reconnect after stop(). A listener `error` (e.g. an undecodable frame) is `listener_error`
//   plus a catch-up; LISTENER_ERROR_LIMIT within the window is fatal. After stop() only a no-op
//   `error` handler stays. `requestHistory` (catch-up, probe: spike rule 2) needs an open socket.
// • `getUserInfo` (S15-09) returns the raw answer, parsed by profile.ts; a throw is `profile_failed`.
// • S15-15: friend/group listing and group history, raw answers returned to the caller only (phones dropped by contacts.ts)
// • `sendText` returns the msgId (spike rule 3). zca-js 2.2.0 sets `clientId: Date.now()` inside
//   sendMessage and neither takes nor returns it: `cliMsgId` is null, correlation uses msgId only.
// • `fatal` (once): the child must exit (`consumer_failed`: onEvent threw or rejected, e.g.
//   credentials not persisted; `listener_errors`). `qr` carries the QR image and `credentials`
//   the login info: secrets stay inside the process and pass only through validated IPC, never logged.
//   Errors and every other event carry stable codes only (no SDK text or payload; invariant 7).
import { LoginQRCallbackEventType, ThreadType, Zalo, type Credentials } from 'zca-js';
import { z } from 'zod';
import {
  externalIdSchema,
  normalizeZaloDisplayName,
  type SendCommand,
  type SendImageMimeType,
} from '@spamkt/shared';
import { AUXILIARY_EVENTS, type AuxiliaryEvent } from './ingest-types.js';
import { SyncRecorder, syncCause, tapSocket, type SyncDiag } from './sync-diag.js';
import type { SentIds } from './origin.js';
import { credentialsSchema, type ZaloCredentials } from '../session/credentials-schema.js';
import { toCloseCode } from '../session/lifecycle.js';

/** zca-js 2.2.0 renews nothing by itself: its QR expires 100 s after generation (loginQR.js). */
export const ZCA_QR_TTL_MS = 100_000;
export const QR_EVENT = LoginQRCallbackEventType;
export const DEFAULT_MAX_QR_RENEWALS = 5;
export const LISTENER_ERROR_LIMIT = 3;
export const LISTENER_ERROR_WINDOW_MS = 60_000;

/** The SDK options this port always uses. */
const MAX_HISTORY_PAGES = 6; // 50 per page: covers GROUP_HISTORY_COUNT with room for short pages
export const SDK_OPTIONS = { selfListen: true, checkUpdate: false, logging: false } as const;

/** The parts of zca-js this port uses, structurally, so tests inject a fake. */
export interface ZcaListener {
  on(event: string, handler: (...args: unknown[]) => void): unknown;
  start(options: { retryOnClose: boolean }): void;
  stop(): void;
  removeAllListeners(): unknown;
  requestOldMessages(threadType: ThreadType, lastMsgId?: string | null): void;
}
export interface ZcaImagePayload {
  msg: string;
  attachments: {
    data: Buffer;
    filename: string;
    metadata: { totalSize: number };
  }[];
}
export interface ZcaApi {
  readonly listener: ZcaListener;
  getOwnId(): string;
  /** Used by sendMessage itself for attachments; wrapped by guardUpload. */
  uploadAttachment?: (...args: unknown[]) => Promise<unknown>;
  sendMessage(
    text: string | ZcaImagePayload,
    threadId: string,
    type: ThreadType,
  ): Promise<{
    message: { msgId: number | string } | null;
    attachment?: readonly { msgId?: number | string }[] | null;
  }>;
  /** zca-js 2.2.0: `{ changed_profiles: { [key]: { userId, phoneNumber?, globalId?, … } } }`. */
  getUserInfo(userId: string | string[]): Promise<unknown>;
  /** Pinned 2.2.0: Promise<UserBasic>, runtime checked here before projecting uid/globalId. */
  findUser(phoneNumber: string): Promise<unknown>;
  getAllFriends(count?: number, page?: number): Promise<unknown>;
  /** zca-js 2.4.0 alias list: `{ items: [{ userId, alias }], updateTime }`, newer pages unknown. */
  getAliasList?(count?: number, page?: number): Promise<unknown>;
  getAllGroups(): Promise<unknown>;
  /** zca-js 2.4.0: needs the started listener; the phone may ask the user to confirm. */
  syncMessages?(options: {
    from: number;
    deviceName?: string;
    onProgress?: (event: unknown) => void;
    // Added by patches/zca-sync-batches.mjs.
    pauseMs?: number;
    skipPartitions?: readonly string[];
    onBatch?: (batch: unknown) => Promise<void>;
  }): Promise<unknown>;
  getGroupInfo(groupId: string | string[]): Promise<unknown>;
  /** zca-js 2.4.0 (Zalo removed /api/group/history): one page of up to 50, `hasMore`/`lastMsgId`/`isOld` to continue. */
  getCloudMessage(
    groupId: string,
    lastMsgId?: string,
    options?: { isOld?: boolean },
  ): Promise<unknown>;
  /** zca-js 2.2.0 sticker catalogue lookup; optional in test fakes that never send stickers. */
  getStickersDetail?(
    stickerId: number,
  ): Promise<readonly { stickerWebpUrl?: unknown; stickerUrl?: unknown }[]>;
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

// UserBasic fields from the commissioned offline 2.2.0 evidence (S11-01 B1).
const lookupIdentitySchema = z.object({
  uid: z.string().trim().min(1).max(128),
  globalId: z.preprocess(
    (value) => (value == null || (typeof value === 'string' && value.trim() === '') ? null : value),
    z.string().trim().min(1).max(128).nullable(),
  ),
});
/** The Zalo name of a `findUser` answer, in the order the profile parser uses. */
const lookupName = (raw: unknown): { name?: string } => {
  const user = raw as { display_name?: unknown; zalo_name?: unknown };
  const name =
    normalizeZaloDisplayName(user.display_name) ?? normalizeZaloDisplayName(user.zalo_name);
  return name === null ? {} : { name };
};
const guardedUploads = new WeakSet<ZcaApi>();
/** zca-js 2.2.0 `sendMessage` uploads a photo through `api.uploadAttachment` and only then posts the
 * message, so a failure there is provably unsent. An upload Zalo refuses with photoId -1 resolves
 * empty and posts nothing: the same failure. zca-port.test.ts pins both on the installed SDK. */
function guardUpload(api: ZcaApi): void {
  const upload = api.uploadAttachment;
  if (upload === undefined || guardedUploads.has(api)) return;
  guardedUploads.add(api);
  api.uploadAttachment = async (...args) => {
    let files: unknown;
    try {
      files = await upload.apply(api, args);
    } catch (error) {
      throw new ZcaPortError('upload_failed', sendSdkCode(error));
    }
    if (!Array.isArray(files) || files.length === 0) throw new ZcaPortError('upload_failed');
    return files;
  };
}
type PortLookupResult =
  | ({ status: 'found'; name?: string } & z.infer<typeof lookupIdentitySchema>)
  | { status: 'not_connected' }
  | { status: 'failed'; reason: 'provider_error' | 'malformed_result' };

/**
 * Rest before each message request of a phone sync: back-to-back requests got 1006, and so did 5 s
 * on 635 conversations (30/12/2026: four drops, each at the 4th or 6th request).
 */
export const SYNC_PAUSE_MS = 20_000;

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
  | {
      type: 'credentials';
      credentials: ZaloCredentials;
      selfUid: string;
      displayName: string | null;
    }
  | { type: 'connected' }
  | { type: 'history' }
  | { type: 'disconnected' | 'closed'; closeCode: number | null }
  | {
      type: 'error';
      code:
        'listener_error' | 'input_failed' | 'history_failed' | 'qr_invalid' | 'self_uid_invalid';
    }
  | { type: 'fatal'; code: 'consumer_failed' | 'listener_errors' };

export type ZcaPortErrorCode =
  | 'self_uid_invalid'
  | 'invalid_credentials' // saved credentials fail the schema: never sent to the SDK
  | 'credentials_invalid' // a QR login's new login info fails the schema: the login fails
  | 'credentials_rejected' // Zalo answered a saved login without login info: expired or revoked
  | 'login_failed' // anything else (network, HTTP, SDK): transient, the saved session may be fine
  | 'qr_failed'
  | 'qr_declined' // the owner declined on the phone: not renewed
  | 'qr_expired' // expired after maxQrRenewals renewals
  | 'login_in_progress'
  | 'not_logged_in'
  | 'already_logged_in'
  | 'already_started'
  | 'unsupported' // not in this port yet (lookup by phone, media download)
  | 'start_failed'
  | 'not_connected' // no open socket: zca-js would drop the request silently
  | 'stopped'
  | 'history_failed'
  | 'send_failed'
  | 'upload_failed' // the photo never reached Zalo's file store, so no message was posted
  | 'profile_failed'
  | 'contacts_failed'
  | 'busy' // a contact collection already runs for this account (S15-15c)
  | 'group_history_failed'
  | 'sync_messages_failed'
  | 'sync_unsupported' // the SDK has no syncMessages
  | 'sync_incompatible' // Zalo's libzproto build no longer matches this zca-js (needs a glue update)
  | 'sync_refused' // Zalo refused the sync request (ack code in sdkCode)
  | 'sync_sdk_failed' // any other SDK failure of the sync (phone offline/rejected, keys, timeout)
  | 'sync_ingest_failed' // converted messages could not be written to the durable ingress
  | 'sticker_failed';

export class ZcaPortError extends Error {
  override readonly name = 'ZcaPortError';
  /** `sdkCode`: the SDK's numeric error code (a number, never its text), when it gave one. */
  constructor(
    readonly code: ZcaPortErrorCode,
    readonly sdkCode?: number,
    readonly diag?: SyncDiag,
  ) {
    super(code); // a stable code, never SDK text
  }
}

/** The SDK's numeric error code, if any; its message is never read for output. */
const sdkNumericCode = (err: unknown): number | undefined => {
  const code = (err as { code?: unknown } | null)?.code;
  // Same bound as the IPC schema: a larger code would get the whole result refused.
  return typeof code === 'number' && Number.isSafeInteger(code) && Math.abs(code) <= 1_000_000
    ? code
    : undefined;
};
/** The code of Zalo's own refusal of a send. Only `ZcaApiError`: a DOMException (abort, timeout)
 * also has a numeric `code`, and it means no answer came. */
const sendSdkCode = (err: unknown): number | undefined =>
  (err as { name?: unknown } | null)?.name === 'ZcaApiError' ? sdkNumericCode(err) : undefined;
// zca-js 2.4.0 syncMessages throws this text when Zalo answers the request with an error ack.
// Matched only to choose a stable constant; the text itself is never kept or logged.
// zca-js throws this text when Zalo's wasm module no longer matches its glue (a new web build).
const syncIncompatible = (err: unknown) =>
  err instanceof Error && err.message.includes('libzproto) is not compatible');
const syncRefused = (err: unknown) =>
  err instanceof Error && err.message.startsWith('Zalo refused the sync request');

export interface ZcaPortOptions {
  inputs: ZcaInputs;
  onEvent: (event: ZcaPortEvent) => unknown;
  sdk?: ZcaSdkFactory;
  language?: string;
  now?: () => number; // wall clock (epoch ms) for a QR's expiry
  clock?: () => number; // monotonic ms for the listener error window
  maxQrRenewals?: number; // expired QRs renewed per login (default DEFAULT_MAX_QR_RENEWALS)
}

/** zca thread types, so callers pass one without importing zca-js (invariant 5). */
export const THREAD = { user: ThreadType.User, group: ThreadType.Group } as const;
const quietly = (step: () => unknown) => {
  try {
    step();
  } catch {
    // cleanup goes on; nothing of the SDK error is kept
  }
};
// zca-js 2.2.0 loginCookie throws exactly this when Zalo answered without login info (expired or
// revoked cookie); HTTP and network failures throw otherwise.
const authRejected = (err: unknown) =>
  err instanceof Error && err.name === 'ZcaApiError' && err.message === 'Đăng nhập thất bại';
/** Runs `call`; a throw, or a rejection of any thenable it returns, goes to `failed`. */
const observe = (call: () => unknown, failed: () => void, done?: () => void): void =>
  void Promise.try(call).then(() => done?.(), failed);

export class ZcaPort {
  readonly #o: Required<Omit<ZcaPortOptions, 'sdk'>>;
  readonly #client: ZcaClient;
  #api: ZcaApi | null = null;
  #loggingIn = false;
  #stopped = false;
  #started = false;
  #open = false; // the socket answered `connected` and has not closed since
  #fatal = false;
  #errors: number[] = []; // listener error times in the window
  readonly #sync = new SyncRecorder();
  #abortQr: (() => unknown) | null = null;
  #cancelLogin: ((code: ZcaPortErrorCode) => void) | null = null;
  #qrRenewals = 0;
  #displayName: string | null = null;
  #loginInfo: ZaloCredentials | null = null; // emitted once the login succeeded

  constructor(options: ZcaPortOptions) {
    const { inputs, onEvent } = options;
    this.#o = {
      inputs,
      onEvent,
      language: options.language ?? 'vi',
      now: options.now ?? Date.now,
      clock: options.clock ?? (() => performance.now()),
      maxQrRenewals: options.maxQrRenewals ?? DEFAULT_MAX_QR_RENEWALS,
    };
    this.#client = (options.sdk ?? zcaSdk)(SDK_OPTIONS);
  }

  /** Logs in with saved credentials; throws ZcaPortError (the child falls back to QR). */
  loginSaved(credentials: ZaloCredentials): Promise<void> {
    const parsed = credentialsSchema.safeParse(credentials);
    if (!parsed.success) return Promise.reject(new ZcaPortError('invalid_credentials'));
    return this.#login('login_failed', () => this.#client.login(parsed.data as Credentials), true);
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
    const closed = (type: 'disconnected' | 'closed', code: unknown, reason: unknown) => {
      this.#open = false;
      this.#sync.closed(toCloseCode(code), reason);
      this.#emit({ type, closeCode: toCloseCode(code) });
    };
    on('connected', () => {
      this.#open = true;
      this.#emit({ type: 'connected' });
    });
    on('disconnected', (code, reason) => closed('disconnected', code, reason));
    on('closed', (code, reason) => closed('closed', code, reason));
    on('sync_event', (event) => this.#sync.syncEvent(event));
    on('error', () => this.#listenerError()); // SDK text dropped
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
    tapSocket(l, this.#sync); // the socket exists only once started
    this.#started = true;
  }

  /** Catch-up and the liveness probe: the answer arrives as `history` (old_messages). */
  requestHistory(threadType: SendCommand['threadType'] = 'user', lastMsgId?: string): void {
    const api = this.#ready();
    if (!this.#open) throw new ZcaPortError('not_connected');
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
    } catch (error) {
      throw new ZcaPortError('send_failed', sendSdkCode(error));
    }
    const valid = (typeof id === 'number' && Number.isSafeInteger(id)) || typeof id === 'string';
    // cliMsgId: zca-js 2.2.0 keeps its clientId to itself (see the header).
    return { externalEventId: valid && String(id) !== '' ? String(id) : null, cliMsgId: null };
  }

  /**
   * One image send (ported from workshopman-crm S14-14 zca-driver): zca-js 2.2.0 takes the image
   * bytes as an attachment and answers `attachment[0].msgId` (or `message.msgId`). Only the four
   * supported formats get a filename; the adapter validates format and bytes before calling.
   */
  async sendImage(
    bytes: Uint8Array,
    mimeType: SendImageMimeType,
    threadId: string,
    threadType: SendCommand['threadType'],
    caption?: string,
  ): Promise<SentIds> {
    const api = this.#ready();
    guardUpload(api);
    const extensions: Record<SendImageMimeType, string> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/gif': 'gif',
      'image/webp': 'webp',
    };
    const ext = extensions[mimeType];
    if (ext === undefined) throw new ZcaPortError('unsupported');
    let id: unknown;
    try {
      const result = await api.sendMessage(
        {
          // zca-js 2.2.0: with one jpg/png/webp attachment `msg` is the photo's description.
          msg: caption ?? '',
          attachments: [
            {
              data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
              filename: `image.${ext}`,
              metadata: { totalSize: bytes.byteLength },
            },
          ],
        },
        threadId,
        THREAD[threadType],
      );
      id = result.attachment?.[0]?.msgId ?? result.message?.msgId;
    } catch (error) {
      if (error instanceof ZcaPortError && error.code === 'upload_failed') throw error;
      throw new ZcaPortError('send_failed', sendSdkCode(error));
    }
    const valid = (typeof id === 'number' && Number.isSafeInteger(id)) || typeof id === 'string';
    return { externalEventId: valid && String(id) !== '' ? String(id) : null, cliMsgId: null };
  }

  /**
   * One profile lookup by uid (S15-09); the caller (send queue) has already reserved quota. The raw
   * answer carries the full phone: returned to the caller only. A throw is `profile_failed` (the
   * SDK's text, which may quote the phone, never leaves).
   */
  async getUserInfo(uid: string | string[]): Promise<unknown> {
    const api = this.#ready();
    try {
      return await api.getUserInfo(uid);
    } catch {
      throw new ZcaPortError('profile_failed');
    }
  }

  /** Called only from the queued adapter; no provider-code semantics have been established. */
  async findUser(digits: string): Promise<PortLookupResult> {
    if (!this.#open || this.#stopped || !this.#api) return { status: 'not_connected' };
    try {
      const raw = await this.#api.findUser(digits);
      const parsed = lookupIdentitySchema.safeParse(raw);
      return parsed.success
        ? { status: 'found', ...parsed.data, ...lookupName(raw) }
        : { status: 'failed', reason: 'malformed_result' };
    } catch {
      // Allowlist deliberately empty, including 216. Never forward SDK error text or objects.
      return { status: 'failed', reason: 'provider_error' };
    }
  }

  async friendsPage(page: number, count: number): Promise<unknown> {
    const api = this.#ready();
    if (!this.#open) throw new ZcaPortError('not_connected');
    try {
      return await api.getAllFriends(count, page);
    } catch {
      throw new ZcaPortError('contacts_failed');
    }
  }

  /** Whether the logged-in SDK exposes getAliasList (contacts discovery skips it otherwise). */
  aliasesAvailable(): boolean {
    return typeof this.#api?.getAliasList === 'function';
  }

  /** Friend aliases (tên gợi nhớ) for this account; raw, parsed by contacts.ts. */
  async aliasesPage(page: number, count: number): Promise<unknown> {
    const api = this.#ready();
    if (!this.#open) throw new ZcaPortError('not_connected');
    if (typeof api.getAliasList !== 'function') throw new ZcaPortError('contacts_failed');
    try {
      return await api.getAliasList(count, page);
    } catch {
      throw new ZcaPortError('contacts_failed');
    }
  }

  async groupIds(): Promise<unknown> {
    const api = this.#ready();
    if (!this.#open) throw new ZcaPortError('not_connected');
    try {
      return await api.getAllGroups();
    } catch {
      throw new ZcaPortError('contacts_failed');
    }
  }

  async groupInfo(ids: string[]): Promise<unknown> {
    const api = this.#ready();
    if (!this.#open) throw new ZcaPortError('not_connected');
    try {
      return await api.getGroupInfo(ids);
    } catch {
      throw new ZcaPortError('contacts_failed');
    }
  }

  /**
   * The phone's conversations and messages since `from` (epoch ms), raw, handed to `onBatch` one
   * request at a time (patched SDK), so what arrived survives a dropped socket. `skip`: partitions
   * a previous call already delivered.
   */
  async syncMessages(
    from: number,
    onBatch: (batch: unknown, selfUid: string) => Promise<void>,
    skip: readonly string[] = [],
  ): Promise<{ diag: SyncDiag | undefined }> {
    const api = this.#ready();
    if (!this.#open) throw new ZcaPortError('not_connected');
    if (typeof api.syncMessages !== 'function') throw new ZcaPortError('sync_unsupported');
    this.#sync.begin(this.#o.clock());
    let ingestFailed = false;
    const deliver = async (batch: unknown) => {
      try {
        await onBatch(batch, String(api.getOwnId()));
      } catch (err) {
        ingestFailed = true;
        throw err;
      }
    };
    try {
      const rest = await api.syncMessages({
        from,
        deviceName: 'Spa Marketing',
        pauseMs: SYNC_PAUSE_MS,
        skipPartitions: skip,
        onBatch: deliver,
        onProgress: (event) => this.#sync.progress(event),
      });
      // What the SDK still returns at the end: the error list (and, unpatched, everything).
      await deliver(rest);
      return { diag: this.#sync.end(this.#o.clock(), 'none') };
    } catch (err) {
      throw new ZcaPortError(
        ingestFailed
          ? 'sync_ingest_failed'
          : syncIncompatible(err)
            ? 'sync_incompatible'
            : syncRefused(err)
              ? 'sync_refused'
              : 'sync_sdk_failed',
        sdkNumericCode(err),
        this.#sync.end(this.#o.clock(), syncCause(err)),
      );
    }
  }

  async groupHistory(groupId: string, count: number): Promise<unknown> {
    const api = this.#ready();
    if (!this.#open) throw new ZcaPortError('not_connected');
    try {
      // Pages of up to 50, newest first; stops at `count`, at the end, or when a page adds nothing.
      const groupMsgs: unknown[] = [];
      let cursor: string | undefined;
      let isOld = false;
      for (let page = 0; page < MAX_HISTORY_PAGES && groupMsgs.length < count; page++) {
        const answer = (await api.getCloudMessage(groupId, cursor, { isOld })) as {
          groupMsgs?: unknown;
          hasMore?: unknown;
          isOld?: unknown;
          lastMsgId?: unknown;
        } | null;
        const msgs = answer?.groupMsgs;
        if (!Array.isArray(msgs)) throw new ZcaPortError('group_history_failed');
        groupMsgs.push(...msgs);
        const next = typeof answer?.lastMsgId === 'string' ? answer.lastMsgId : undefined;
        if (!answer?.hasMore || msgs.length === 0 || next === undefined || next === cursor) break;
        cursor = next;
        isOld = Boolean(answer.isOld);
      }
      return { groupMsgs };
    } catch (err) {
      if (err instanceof ZcaPortError) throw err;
      throw new ZcaPortError('group_history_failed');
    }
  }

  /**
   * HTTPS image URL of one sticker (zca `getStickersDetail`): animated webp when available, else the
   * still image; null when it has none. Throws ZcaPortError with a stable code on any failure.
   */
  async getStickerImageUrl(stickerId: number): Promise<string | null> {
    if (!Number.isSafeInteger(stickerId) || stickerId <= 0) return null;
    const api = this.#ready();
    if (typeof api.getStickersDetail !== 'function') {
      throw new ZcaPortError('sticker_failed');
    }
    let details: readonly { stickerWebpUrl?: unknown; stickerUrl?: unknown }[];
    try {
      details = await api.getStickersDetail(stickerId);
    } catch {
      throw new ZcaPortError('sticker_failed');
    }
    const first = Array.isArray(details) ? details[0] : undefined;
    const url = [first?.stickerWebpUrl, first?.stickerUrl].find(
      (u): u is string => typeof u === 'string' && u.length <= 2000 && u.startsWith('https://'),
    );
    return url ?? null;
  }

  /** Stops the socket, drops the data handlers and settles a pending login. Idempotent. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#open = false;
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

  async #login(code: ZcaPortErrorCode, run: () => Promise<ZcaApi>, saved = false): Promise<void> {
    if (this.#stopped) throw new ZcaPortError('stopped');
    if (this.#loggingIn) throw new ZcaPortError('login_in_progress');
    if (this.#api) throw new ZcaPortError('already_logged_in');
    this.#loggingIn = true;
    this.#loginInfo = null;
    this.#displayName = null;
    this.#qrRenewals = 0;
    const cancelled = Promise.withResolvers<never>();
    this.#cancelLogin = (end) => cancelled.reject(new ZcaPortError(end));
    // Settled by the SDK or by #cancelLogin, whichever first. An API resolved after a cancel never
    // started its listener (no socket), so there is nothing to close.
    const pending = Promise.try(run);
    pending.catch(() => undefined);
    let api: ZcaApi;
    try {
      api = await Promise.race([pending, cancelled.promise]);
    } catch (err) {
      if (err instanceof ZcaPortError) throw err;
      if (this.#stopped) throw new ZcaPortError('stopped');
      throw new ZcaPortError(saved && authRejected(err) ? 'credentials_rejected' : code);
    } finally {
      this.#loggingIn = false;
      this.#cancelLogin = null;
      this.#abortQr = null;
    }
    if (this.#stopped) throw new ZcaPortError('stopped');
    this.#api = api;
    const credentials = this.#loginInfo;
    this.#loginInfo = null;
    if (!saved) {
      let selfUid: string;
      try {
        selfUid = externalIdSchema.parse(api.getOwnId());
      } catch {
        this.#emit({ type: 'error', code: 'self_uid_invalid' });
        this.stop(); // also clears #api, even if getOwnId throws
        throw new ZcaPortError('self_uid_invalid');
      }
      if (credentials)
        this.#emit({
          type: 'credentials',
          credentials,
          selfUid,
          displayName: this.#displayName,
        });
    }
    this.#displayName = null;
  }

  #qr(event: QrEvent): void {
    if (this.#stopped) return void quietly(() => event.actions?.abort?.()); // e.g. a renewed QR
    this.#abortQr = event.actions?.abort ?? null; // always the current attempt's
    switch (event.type) {
      case LoginQRCallbackEventType.QRCodeGenerated: {
        const image = (event.data as { image?: unknown } | null)?.image;
        if (typeof image !== 'string')
          return void this.#emit({ type: 'error', code: 'qr_invalid' });
        const expiresAt = new Date(this.#o.now() + ZCA_QR_TTL_MS).toISOString();
        return void this.#emit({ type: 'qr', image, expiresAt });
      }
      case LoginQRCallbackEventType.QRCodeExpired: {
        this.#emit({ type: 'qr_cleared', reason: 'expired' });
        if (this.#qrRenewals++ >= this.#o.maxQrRenewals) return this.#endQr('qr_expired');
        // retry() moves to a new attempt; the expired one's abort no longer settles anything.
        this.#abortQr = null;
        return void quietly(() => event.actions?.retry?.());
      }
      case LoginQRCallbackEventType.QRCodeDeclined:
        this.#emit({ type: 'qr_cleared', reason: 'declined' });
        return this.#endQr('qr_declined');
      case LoginQRCallbackEventType.QRCodeScanned: {
        const name = (event.data as { display_name?: unknown } | null)?.display_name;
        const trimmed = typeof name === 'string' ? name.trim() : '';
        this.#displayName = trimmed.length >= 1 && trimmed.length <= 200 ? trimmed : null;
        return void this.#emit({ type: 'qr_cleared', reason: 'scanned' });
      }
      case LoginQRCallbackEventType.GotLoginInfo: {
        const data = { ...(event.data as object), language: this.#o.language };
        const parsed = credentialsSchema.safeParse(data);
        if (!parsed.success) return this.#endQr('credentials_invalid');
        this.#loginInfo = parsed.data;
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

  /** Non-fatal unless repeated: a dropped frame is caught up through the normal history path. */
  #listenerError(): void {
    const now = this.#o.clock();
    this.#errors = [...this.#errors.filter((t) => now - t < LISTENER_ERROR_WINDOW_MS), now];
    this.#emit({ type: 'error', code: 'listener_error' });
    if (this.#errors.length >= LISTENER_ERROR_LIMIT) return this.#fail('listener_errors');
    if (!this.#open) return; // nothing to ask; a reconnect catches up anyway
    try {
      this.requestHistory();
    } catch {
      this.#emit({ type: 'error', code: 'history_failed' });
    }
  }

  #fail(code: Extract<ZcaPortEvent, { type: 'fatal' }>['code']): void {
    if (this.#fatal) return;
    this.#fatal = true;
    this.#emit({ type: 'fatal', code });
  }

  #emit(event: ZcaPortEvent): void {
    if (this.#stopped) return; // e.g. an ingest settling after stop()
    // A consumer that fails (credentials not persisted, history not forwarded) is fatal.
    observe(
      () => this.#o.onEvent(event),
      () => event.type !== 'fatal' && this.#fail('consumer_failed'),
    );
  }

  #input(
    call: () => unknown,
    code: 'input_failed' | 'history_failed' = 'input_failed',
    done?: () => void,
  ): void {
    observe(call, () => this.#emit({ type: 'error', code }), done);
  }
}
