// DEV/TEST ONLY (S2-21d): an interactive scripted zca SDK, i.e. a fake Zalo server driven by files,
// for `make smoke-zalo` (scripts/smoke-zalo.sh). Never built into dist/ (tsconfig.build.json
// excludes testing/), never imported by production code, never reaches Zalo (invariant 10). It
// implements the gateway's own ZcaClient port (types only) and emits the raw shapes normalize.ts
// reads, so the real child, supervisor, Redis streams, core consumer and send queue all run.
//
// One control directory per account (`<ZALO_SCRIPTED_SDK_DIR>/<channelAccountId>/`), written by the
// smoke driver through `docker compose exec`:
// • `loginQR` emits one QR (a 1x1 PNG, never a real login), then waits for a file `scan`: it removes
//   it, emits scanned + login info (synthetic credentials) and resolves. `login` (saved session)
//   resolves at once, so a restarted child reconnects without a new scan.
// • The listener emits `connected` on start, answers every `requestOldMessages` (catch-up, the 60 s
//   probe) with an empty batch, and emits each `inbound-*.json` file ({ msgId, uid, text }) once as
//   a customer `message`, renaming it `*.done`.
// • `sendMessage` returns a fresh msgId, appends `{ msgId, threadId }` to `sent.jsonl` (no text) and
//   then emits the self echo, as Zalo does with selfListen (spike rule 3: the echo may race msgId).
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { RawZcaMessage } from '../channel/normalize.js';
import {
  QR_EVENT,
  type QrEvent,
  type ZcaApi,
  type ZcaClient,
  type ZcaListener,
  type ZcaSdkFactory,
} from '../channel/zca-port.js';

/** A 1x1 transparent PNG (base64, no data: prefix), as zca-js hands its QR image. */
export const SMOKE_QR_IMAGE =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
export const SMOKE_SELF_UID = '7100000000000000001';
export const SMOKE_POLL_MS = 200;
const USER_THREAD = 0;

const zaloId = z.string().regex(/^[1-9]\d{0,30}$/);
export const smokeInboundSchema = z.strictObject({
  msgId: zaloId,
  uid: zaloId,
  text: z.string().min(1).max(500),
});
export type SmokeInbound = z.infer<typeof smokeInboundSchema>;

const inboundMessage = (m: SmokeInbound): RawZcaMessage => ({
  type: USER_THREAD,
  threadId: m.uid,
  isSelf: false,
  data: {
    msgId: m.msgId,
    cliMsgId: String(Date.now()),
    uidFrom: m.uid,
    msgType: 'webchat',
    ts: String(Date.now()),
    content: m.text,
  },
});

type ThreadKind = Parameters<ZcaListener['requestOldMessages']>[0];

class SmokeListener extends EventEmitter implements ZcaListener {
  readonly #dir: string;
  #timer: NodeJS.Timeout | null = null;

  constructor(dir: string) {
    super();
    this.#dir = dir;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#poll(), SMOKE_POLL_MS);
    setImmediate(() => this.#timer && this.emit('connected'));
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  requestOldMessages(threadType: ThreadKind): void {
    setImmediate(() => this.#timer && this.emit('old_messages', [], threadType));
  }

  /** The spa's own message as Zalo echoes it to a selfListen session. */
  echo(msgId: string, text: string, threadId: string): void {
    const at = String(Date.now());
    const echo: RawZcaMessage = {
      type: USER_THREAD,
      threadId,
      isSelf: true,
      data: {
        msgId,
        cliMsgId: at,
        uidFrom: SMOKE_SELF_UID,
        msgType: 'webchat',
        ts: at,
        content: text,
      },
    };
    setImmediate(() => this.#timer && this.emit('message', echo));
  }

  #poll(): void {
    let names: string[];
    try {
      names = readdirSync(this.#dir)
        .filter((n) => /^inbound-[\w-]{1,64}\.json$/.test(n))
        .sort();
    } catch {
      return; // no directory yet: nothing to deliver
    }
    for (const name of names) {
      const file = join(this.#dir, name);
      const parsed = smokeInboundSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      renameSync(file, `${file}.done`); // once, valid or not
      if (parsed.success) this.emit('message', inboundMessage(parsed.data));
    }
  }
}

/** The SDK factory for runChild's `sdk` override, over one account's control directory. */
export function smokeSdk(dir: string): ZcaSdkFactory {
  mkdirSync(dir, { recursive: true });
  let sent = 0;
  const api = (): ZcaApi => {
    const listener = new SmokeListener(dir);
    return {
      listener,
      getOwnId: () => SMOKE_SELF_UID,
      sendMessage: async (text, threadId) => {
        const msgId = `${Date.now()}${String(++sent).padStart(4, '0')}`;
        appendFileSync(join(dir, 'sent.jsonl'), `${JSON.stringify({ msgId, threadId })}\n`);
        listener.echo(msgId, text, String(threadId));
        return { message: { msgId } };
      },
    };
  };
  const client: ZcaClient = {
    login: async () => api(),
    loginQR: (_options, callback) =>
      new Promise<ZcaApi>((resolve, reject) => {
        const scanFile = join(dir, 'scan');
        let timer: NodeJS.Timeout | null = null;
        const abort = () => {
          if (timer) clearInterval(timer);
          timer = null;
          reject(new Error('SMOKE_QR_ABORTED'));
        };
        const event = (type: QrEvent['type'], data: unknown) =>
          callback({ type, data, actions: { abort } });
        event(QR_EVENT.QRCodeGenerated, { image: SMOKE_QR_IMAGE });
        timer = setInterval(() => {
          if (!existsSync(scanFile)) return;
          rmSync(scanFile, { force: true });
          if (timer) clearInterval(timer);
          timer = null;
          event(QR_EVENT.QRCodeScanned, { display_name: 'Smoke Zalo' });
          event(QR_EVENT.GotLoginInfo, {
            imei: 'smoke-imei',
            userAgent: 'smoke/1',
            cookie: [],
          });
          resolve(api());
        }, SMOKE_POLL_MS);
      }),
  };
  return () => client;
}
