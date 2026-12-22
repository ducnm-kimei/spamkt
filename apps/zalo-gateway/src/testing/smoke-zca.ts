// DEV/TEST ONLY (S2-21d): an interactive scripted zca SDK, i.e. a fake Zalo server driven by files,
// for `make smoke-zalo` (scripts/smoke-zalo.sh). Never built into dist/ (tsconfig.build.json
// excludes testing/), never imported by production code, never reaches Zalo (invariant 10). It
// implements the gateway's own ZcaClient port (types only) and emits the raw shapes normalize.ts
// reads, so the real child, supervisor, Redis streams, core consumer and send queue all run.
//
// One control directory per account (`<ZALO_SCRIPTED_SDK_DIR>/<channelAccountId>/`), written by the
// smoke driver through `docker compose exec`:
// • `loginQR` emits one QR (a 1x1 PNG, never a real login), then waits for a file `scan`: it removes
//   it, emits scanned + login info (synthetic credentials, imei SMOKE_IMEI) and resolves. `login`
//   (saved session) resolves at once only for a session this fake issued (imei SMOKE_IMEI), so a
//   restarted child reconnects without a new scan; any other saved session (a real test account's)
//   is refused as a transient login failure (never `credentials_rejected`: nothing is cleared).
//   The supervisor runs only allowlisted tenants in this mode anyway (supervisor/runtime.ts).
// • The listener emits `connected` on start, answers every `requestOldMessages` (catch-up, the 60 s
//   probe) with an empty batch, and emits each `inbound-*.json` file ({ msgId, uid, text }) once as
//   a customer `message`, renaming it `*.done`; an unreadable or invalid file is renamed `*.bad`
//   and reported (`SCRIPTED_INBOUND_INVALID`), never retried.
// • `sendMessage` returns a fresh msgId, appends `{ msgId, threadId }` to `sent.jsonl` (no text) and
//   emits the self echo, as Zalo does with selfListen. Spike rule 3 (the echo may arrive before the
//   msgId): odd sends (the 1st, 3rd, ...) echo first and answer SMOKE_ECHO_LEAD_MS later; even
//   sends answer first, then echo.
// • `getUserInfo(uid)` (S15-09) answers from `profiles.json` ({ "<uid>": { phoneNumber?, globalId? } },
//   synthetic numbers only) as `{ changed_profiles: { [uid]: { userId: uid, ...entry } } }`; no file
//   or no entry: `{ changed_profiles: {} }` (a stranger Zalo does not show). A file with
//   `"__fail": true` makes every call throw `fake_failure`.
// • `findUser(digits)` (S11-01c) answers from `lookups.json`, keyed by the digits the adapter sends
//   (country code, no `+`; synthetic numbers only): `{ uid, globalId? }` resolves a synthetic
//   `UserBasic` as pinned by zca-js 2.2.0 (no globalId unless given), `{ "__code": n }` rejects an
//   Error with that `code` (not a real provider meaning), `{ "__malformed": true }` resolves `{}`;
//   no file or no entry rejects `SCRIPTED_LOOKUP_NOT_CONFIGURED`.
// • `portal-codes.jsonl` (S11-08c, dev/test only): a text send that starts with the portal
//   verification-code anchor appends `{ msgId, threadId, text }` (mode 0600) so the smoke driver can
//   read the code and delete the file; no other text is ever written, `sent.jsonl` stays text-free.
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
import { PORTAL_CODE_ANCHOR } from '@spamkt/shared';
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

/** The account's own Zalo uid: optional `<dir>/self-uid` (one distinct uid per fake account), else SMOKE_SELF_UID. */
function selfUidOf(dir: string): string {
  const file = join(dir, 'self-uid');
  if (!existsSync(file)) return SMOKE_SELF_UID;
  const uid = readFileSync(file, 'utf8').trim();
  if (!/^[0-9]{1,32}$/.test(uid)) throw new Error('SMOKE_SELF_UID_INVALID');
  return uid;
}
export const SMOKE_IMEI = 'smoke-imei';
export const SMOKE_ECHO_LEAD_MS = 100;
export const SMOKE_GROUP_ID = '7100000000000000021';
const SMOKE_FRIENDS = [
  {
    userId: '7100000000000000011',
    displayName: 'Smoke Friend 1',
    globalId: 'smoke-global-1',
    phoneNumber: '84912345678',
    isFr: 1,
  },
  {
    userId: '7100000000000000012',
    displayName: 'Smoke Friend 2',
    phoneNumber: '84987654321',
    isFr: 1,
  },
];
const smokeGroupHistory = (count: number) => ({
  groupMsgs: SMOKE_FRIENDS.map((friend, i) => ({
    type: 1,
    threadId: SMOKE_GROUP_ID,
    isSelf: false,
    data: {
      msgId: `710000000000000003${i}`,
      cliMsgId: `smoke-group-${i}`,
      uidFrom: friend.userId,
      uidTo: SMOKE_GROUP_ID,
      dName: friend.displayName,
      msgType: 'webchat',
      ts: String(1_760_000_000_000 + i),
      content: `Smoke group message ${i + 1}`,
    },
  })).slice(0, count),
  more: 0,
});
export type SmokeReport = (code: string) => void;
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
  readonly #report: SmokeReport;
  #timer: NodeJS.Timeout | null = null;

  constructor(dir: string, report: SmokeReport) {
    super();
    this.#dir = dir;
    this.#report = report;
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
  echo(msgId: string, content: string | { image: true }, threadId: string): void {
    const at = String(Date.now());
    const image = typeof content !== 'string';
    const echo: RawZcaMessage = {
      type: USER_THREAD,
      threadId,
      isSelf: true,
      data: {
        msgId,
        cliMsgId: at,
        uidFrom: selfUidOf(this.#dir),
        msgType: image ? 'chat.photo' : 'webchat',
        ts: at,
        content: image ? {} : content,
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
      let parsed: SmokeInbound | undefined;
      try {
        parsed = smokeInboundSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
      } catch {
        parsed = undefined;
      }
      try {
        renameSync(file, parsed ? `${file}.done` : `${file}.bad`); // once, valid or not
      } catch {
        this.#report('SCRIPTED_INBOUND_RENAME_FAILED');
        continue; // not emitted: it would be emitted again on the next poll
      }
      if (parsed) this.emit('message', inboundMessage(parsed));
      else this.#report('SCRIPTED_INBOUND_INVALID');
    }
  }
}

/** The fake `getUserInfo` answer of `dir`/profiles.json for `uid` (see the header). */
export function smokeUserInfo(dir: string, uid: string): unknown {
  let file: unknown;
  try {
    file = JSON.parse(readFileSync(join(dir, 'profiles.json'), 'utf8'));
  } catch {
    file = null; // no file (or unreadable): nobody has a profile
  }
  const profiles =
    typeof file === 'object' && file !== null ? (file as Record<string, unknown>) : {};
  if (profiles['__fail'] === true) throw new Error('fake_failure');
  const entry = Object.hasOwn(profiles, uid) ? profiles[uid] : undefined;
  if (typeof entry !== 'object' || entry === null) return { changed_profiles: {} };
  return { changed_profiles: { [uid]: { ...entry, userId: uid } } };
}

/** The fake `findUser` answer of `dir`/lookups.json for `digits` (see the header). */
export function smokeFindUser(dir: string, digits: string): unknown {
  let file: unknown;
  try {
    file = JSON.parse(readFileSync(join(dir, 'lookups.json'), 'utf8'));
  } catch {
    file = null; // no file (or unreadable): no lookup is scripted
  }
  const lookups =
    typeof file === 'object' && file !== null ? (file as Record<string, unknown>) : {};
  const entry = Object.hasOwn(lookups, digits) ? lookups[digits] : undefined;
  if (typeof entry !== 'object' || entry === null)
    throw new Error('SCRIPTED_LOOKUP_NOT_CONFIGURED');
  const { uid, globalId, __code, __malformed } = entry as Record<string, unknown>;
  if (__malformed === true) return {};
  if (__code !== undefined)
    throw Object.assign(new Error('SCRIPTED_LOOKUP_ERROR'), { code: __code });
  return {
    avatar: '',
    cover: '',
    status: '',
    gender: 0,
    dob: 0,
    sdob: '',
    ...(globalId !== undefined && { globalId }),
    bizPkg: {},
    uid,
    zalo_name: 'Smoke Lookup',
    display_name: 'Smoke Lookup',
  };
}

/** The SDK factory for runChild's `sdk` override, over one account's control directory. */
export function smokeSdk(dir: string, report: SmokeReport = () => undefined): ZcaSdkFactory {
  mkdirSync(dir, { recursive: true });
  let sent = 0;
  const api = (): ZcaApi => {
    const listener = new SmokeListener(dir, report);
    return {
      listener,
      getOwnId: () => selfUidOf(dir),
      sendMessage: async (payload, threadId) => {
        const n = ++sent;
        const msgId = `${Date.now()}${String(n).padStart(4, '0')}`;
        const image = typeof payload !== 'string';
        appendFileSync(
          join(dir, 'sent.jsonl'),
          `${JSON.stringify({ msgId, threadId, ...(image ? { image: true } : {}) })}\n`,
        );
        if (
          typeof payload === 'string' &&
          payload.normalize('NFC').startsWith(PORTAL_CODE_ANCHOR)
        ) {
          appendFileSync(
            join(dir, 'portal-codes.jsonl'),
            `${JSON.stringify({ msgId, threadId, text: payload })}\n`,
            { mode: 0o600 },
          );
        }
        const echo = image ? { image: true as const } : payload;
        if (n % 2 === 1) {
          listener.echo(msgId, echo, String(threadId)); // echo first (spike rule 3)
          await new Promise((r) => setTimeout(r, SMOKE_ECHO_LEAD_MS));
        } else setTimeout(() => listener.echo(msgId, echo, String(threadId)), 0);
        return image ? { message: { msgId }, attachment: [{ msgId }] } : { message: { msgId } };
      },
      getUserInfo: async (uid) => {
        if (!Array.isArray(uid)) return smokeUserInfo(dir, uid);
        const merged = {};
        for (const id of uid) {
          const one = smokeUserInfo(dir, id) as { changed_profiles: object };
          Object.assign(merged, one.changed_profiles);
        }
        return { changed_profiles: merged };
      },
      findUser: async (digits) => smokeFindUser(dir, digits),
      getAllFriends: async (count = 200, page = 1) =>
        SMOKE_FRIENDS.slice((page - 1) * count, page * count),
      getAliasList: async () => ({ items: [], updateTime: '' }),
      getAllGroups: async () => ({ version: '1', gridVerMap: { [SMOKE_GROUP_ID]: '1' } }),
      getGroupInfo: async (ids) => ({
        gridInfoMap: (Array.isArray(ids) ? ids : [ids]).includes(SMOKE_GROUP_ID)
          ? { [SMOKE_GROUP_ID]: { groupId: SMOKE_GROUP_ID, name: 'Smoke Group', totalMember: 3 } }
          : {},
      }),
      getCloudMessage: async (id) =>
        id === SMOKE_GROUP_ID ? smokeGroupHistory(2) : { groupMsgs: [], hasMore: 0 },
    };
  };
  const client: ZcaClient = {
    // Only a session this fake issued: a real (test) account's session is never "connected" here.
    login: async (credentials) => {
      if ((credentials as { imei?: unknown } | null)?.imei !== SMOKE_IMEI) {
        report('SCRIPTED_FOREIGN_SESSION');
        throw new Error('SCRIPTED_FOREIGN_SESSION');
      }
      return api();
    },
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
            imei: SMOKE_IMEI,
            userAgent: 'smoke/1',
            cookie: [],
          });
          resolve(api());
        }, SMOKE_POLL_MS);
      }),
  };
  return () => client;
}
