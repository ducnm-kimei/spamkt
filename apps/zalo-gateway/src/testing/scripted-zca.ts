// TEST ONLY (S2-19e): a scripted zca SDK, i.e. a deterministic fake Zalo server, for the forked
// session child of the gateway no-loss soak (scripted-child.ts). Never built into dist/
// (tsconfig.build.json excludes testing/), never imported by production code, never reaches Zalo
// (invariant 10). It implements the gateway's own ZcaClient port (types only: the SDK package itself
// is never loaded from here) and emits the raw event shapes normalize.ts reads.
//
// The server's state persists in one JSON file (env SCRIPTED_ZCA_STATE), so a SIGKILLed child and
// the next fork share it. Its format is a contract with apps/api/test/soak (which writes the first
// state and cannot import this file):
//   { version: 1, seed, total, intervalMs, overlap, startAt, selfUid, delivered }
// • Message i (0-based): msgId = seed × 10^6 + i + 1, customer uid = seed × 100 + (i mod 5) + 1,
//   ts = startAt + i (ms), text synthetic (`scripted message <i+1>`; no name, phone or real text).
// • `login` reads the file; its listener's `start` emits `connected` (asynchronously), then one
//   `message` every intervalMs from the `delivered` cursor, writing the cursor after each emit
//   (atomic rename: a kill never leaves half a file). An emit the child did not make durable is
//   therefore a message the next session only gets through history: that is what the soak proves.
// • `requestOldMessages(user)` emits `old_messages` with every message from `overlap` (a share of
//   what was delivered before this session started) before the session's start up to now: the
//   overlap is the part the previous session may already have stored. A group request gets an empty
//   batch (user threads only). `sendMessage` and `loginQR` reject: inbound only.
import { EventEmitter } from 'node:events';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import type { RawZcaMessage } from '../channel/normalize.js';
import type { ZcaApi, ZcaClient, ZcaListener, ZcaSdkFactory } from '../channel/zca-port.js';

export const SCRIPTED_THREADS = 5;
const MSG_ID_STRIDE = 1_000_000n;
const UID_STRIDE = 100n;
const USER_THREAD = 0;

const zaloId = z.string().regex(/^[1-9]\d{0,127}$/);
export const scriptedStateSchema = z
  .strictObject({
    version: z.literal(1),
    seed: z.string().regex(/^[1-9]\d{0,11}$/), // msgIds stay distinct: total < 10^6
    total: z
      .int()
      .min(1)
      .max(Number(MSG_ID_STRIDE) - 1),
    intervalMs: z.int().min(1).max(60_000),
    overlap: z.number().min(0).max(1),
    startAt: z.int().positive(),
    selfUid: zaloId,
    delivered: z.int().min(0),
  })
  .refine((s) => s.delivered <= s.total, 'delivered exceeds total');
export type ScriptedState = z.infer<typeof scriptedStateSchema>;

export const readScriptedState = (file: string): ScriptedState =>
  scriptedStateSchema.parse(JSON.parse(readFileSync(file, 'utf8')));

/** Atomic (write then rename): a SIGKILL leaves the old cursor or the new one, never a torn file. */
export function writeScriptedState(file: string, state: ScriptedState): void {
  const next = `${file}.next`;
  writeFileSync(next, `${JSON.stringify(state)}\n`);
  renameSync(next, file);
}

export const scriptedMsgId = (seed: string, i: number): string =>
  String(BigInt(seed) * MSG_ID_STRIDE + BigInt(i + 1));

/** Message i of the script, as a zca `message` / `old_messages` item (a customer, user thread). */
export function scriptedMessage(
  state: Pick<ScriptedState, 'seed' | 'startAt'>,
  i: number,
): RawZcaMessage & { threadId: string; data: { msgId: string; ts: string } } {
  const uid = String(BigInt(state.seed) * UID_STRIDE + BigInt((i % SCRIPTED_THREADS) + 1));
  const ts = String(state.startAt + i);
  return {
    type: USER_THREAD,
    threadId: uid,
    isSelf: false,
    data: {
      msgId: scriptedMsgId(state.seed, i),
      cliMsgId: ts,
      uidFrom: uid,
      msgType: 'webchat',
      ts,
      content: `scripted message ${i + 1}`,
    },
  };
}

/** A user history batch: from `overlap` before `anchor` (the session's start cursor) to now. */
export function catchUpBatch(state: ScriptedState, anchor: number) {
  const from = Math.max(0, anchor - Math.ceil(anchor * state.overlap));
  return Array.from({ length: Math.max(0, state.delivered - from) }, (_, k) =>
    scriptedMessage(state, from + k),
  );
}

type ThreadKind = Parameters<ZcaListener['requestOldMessages']>[0];

class ScriptedListener extends EventEmitter implements ZcaListener {
  readonly #file: string;
  readonly #state: ScriptedState;
  readonly #anchor: number; // the cursor when this session logged in
  #running = false;
  #timer: NodeJS.Timeout | null = null;

  constructor(file: string, state: ScriptedState) {
    super();
    this.#file = file;
    this.#state = state;
    this.#anchor = state.delivered;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    setImmediate(() => {
      if (!this.#running) return;
      this.emit('connected');
      this.#next();
    });
  }

  stop(): void {
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  requestOldMessages(threadType: ThreadKind): void {
    const batch = Number(threadType) === USER_THREAD ? catchUpBatch(this.#state, this.#anchor) : [];
    setImmediate(() => {
      if (this.#running) this.emit('old_messages', batch, threadType);
    });
  }

  #next(): void {
    if (!this.#running || this.#state.delivered >= this.#state.total) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (!this.#running) return;
      const i = this.#state.delivered;
      this.emit('message', scriptedMessage(this.#state, i));
      this.#state.delivered = i + 1;
      writeScriptedState(this.#file, this.#state);
      this.#next();
    }, this.#state.intervalMs);
  }
}

type ContactCall = 'getAllFriends' | 'getAllGroups' | 'getGroupInfo' | 'getCloudMessage';
export interface ScriptedContacts {
  friends?: unknown[][];
  /** S29-01: alias list pages, e.g. `[{ items: [{ userId, alias }] }]`. */
  aliases?: unknown[];
  groups?: unknown;
  groupInfo?: unknown;
  groupHistory?: unknown;
  failOn?: ContactCall;
}

/** The SDK factory for runChild's `sdk` override: every login resumes from the file's cursor. */
export function scriptedSdk(stateFile: string, script: ScriptedContacts = {}): ZcaSdkFactory {
  const answer = (call: ContactCall, raw: unknown): unknown => {
    if (script.failOn === call) throw new Error('SCRIPTED_CONTACTS_FAILED');
    return raw;
  };
  const client: ZcaClient = {
    login: async () => {
      const state = readScriptedState(stateFile);
      const api: ZcaApi = {
        listener: new ScriptedListener(stateFile, state),
        getOwnId: () => state.selfUid,
        sendMessage: () => Promise.reject(new Error('SCRIPTED_INBOUND_ONLY')),
        getUserInfo: () => Promise.reject(new Error('SCRIPTED_INBOUND_ONLY')),
        findUser: () => Promise.reject(new Error('SCRIPTED_LOOKUP_NOT_CONFIGURED')),
        getAllFriends: async (_count, page = 1) =>
          answer('getAllFriends', script.friends?.[page - 1] ?? []),
        getAliasList: async (count = 100, page = 1) => {
          void count;
          return script.aliases?.[page - 1] ?? { items: [], updateTime: '' };
        },
        getAllGroups: async () =>
          answer('getAllGroups', script.groups === undefined ? { gridVerMap: {} } : script.groups),
        getGroupInfo: async () =>
          answer(
            'getGroupInfo',
            script.groupInfo === undefined ? { gridInfoMap: {} } : script.groupInfo,
          ),
        getCloudMessage: async () =>
          answer(
            'getCloudMessage',
            script.groupHistory === undefined ? { groupMsgs: [], hasMore: 0 } : script.groupHistory,
          ),
      };
      return api;
    },
    loginQR: () => Promise.reject(new Error('SCRIPTED_NO_QR')),
  };
  return () => client;
}
