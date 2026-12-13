// The scripted zca SDK (S2-19e): a deterministic fake Zalo server over a JSON state file. No Redis,
// no network (invariant 10); the messages are synthetic (no names, phone numbers or real text).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeMessage } from '../channel/normalize.js';
import type { ZcaApi, ZcaListener } from '../channel/zca-port.js';
import {
  catchUpBatch,
  readScriptedState,
  SCRIPTED_THREADS,
  scriptedMessage,
  scriptedMsgId,
  scriptedSdk,
  writeScriptedState,
  type ScriptedState,
} from './scripted-zca.js';

type ThreadKind = Parameters<ZcaListener['requestOldMessages']>[0];
const USER = 0 as ThreadKind;
const GROUP = 1 as ThreadKind;
const SELF = '2000000000000000002';
const SCOPE = {
  tenantId: '0199e000-0000-7000-8000-000000000001',
  channelAccountId: '0199e000-0000-7000-8000-0000000000a1',
  selfUid: SELF,
};
const BASE: ScriptedState = {
  version: 1,
  seed: '424242',
  total: 12,
  intervalMs: 5,
  overlap: 0.25,
  startAt: 1_760_000_000_000,
  selfUid: SELF,
  delivered: 0,
};
const CREDS = { imei: 'scripted-imei', userAgent: 'scripted/1', cookie: [] };
const WAIT = { timeout: 5_000, interval: 5 };

const dirs: string[] = [];
const apis: ZcaApi[] = [];
afterEach(() => {
  for (const api of apis.splice(0)) {
    api.listener.stop();
    api.listener.removeAllListeners();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stateFile(state: Partial<ScriptedState> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'scripted-zca-'));
  dirs.push(dir);
  const file = join(dir, 'state.json');
  writeScriptedState(file, { ...BASE, ...state });
  return file;
}

/** One login over `file`; collects what its listener emits (ids only). */
async function session(file: string) {
  const api = await scriptedSdk(file)({
    selfListen: true,
    checkUpdate: false,
    logging: false,
  }).login(CREDS);
  apis.push(api);
  const seen = { connected: 0, messages: [] as string[], batches: [] as [string[], unknown][] };
  const idOf = (m: unknown) => String((m as { data: { msgId: string } }).data.msgId);
  api.listener.on('connected', () => void seen.connected++);
  api.listener.on('message', (m) => void seen.messages.push(idOf(m)));
  api.listener.on('old_messages', (batch, type) => {
    seen.batches.push([(batch as unknown[]).map(idOf), type]);
  });
  return { api, seen };
}

const ids = (state: Pick<ScriptedState, 'seed'>, from: number, to: number) =>
  Array.from({ length: to - from }, (_, k) => scriptedMsgId(state.seed, from + k));

describe('scripted messages', () => {
  it('derives the same msgIds from the same seed, distinct ones from another seed', () => {
    const a = Array.from({ length: 50 }, (_, i) => scriptedMessage(BASE, i));
    const again = Array.from({ length: 50 }, (_, i) => scriptedMessage(BASE, i));
    const other = Array.from({ length: 50 }, (_, i) => scriptedMessage({ ...BASE, seed: '7' }, i));
    expect(again).toEqual(a);
    const msgIds = a.map((m) => m.data.msgId);
    expect(new Set(msgIds).size).toBe(50);
    expect(msgIds).toEqual(ids(BASE, 0, 50));
    expect(msgIds[0]).toBe('424242000001'); // seed × 10^6 + i + 1: the soak recomputes it
    expect(other.map((m) => m.data.msgId).filter((id) => msgIds.includes(id))).toEqual([]);
    const ts = a.map((m) => Number(m.data.ts));
    expect(ts).toEqual([...ts].sort((x, y) => x - y));
    expect(new Set(ts).size).toBe(50);
    expect(new Set(a.map((m) => m.threadId)).size).toBe(SCRIPTED_THREADS);
  });

  it('is a customer message the gateway normalizer accepts as is', () => {
    for (const i of [0, 1, 11]) {
      const raw = scriptedMessage(BASE, i);
      const result = normalizeMessage(SCOPE, raw, new Date(BASE.startAt + 60_000).toISOString());
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.event).toMatchObject({
        type: 'message',
        externalEventId: scriptedMsgId(BASE.seed, i),
        threadType: 'user',
        threadId: raw.threadId,
        senderUid: raw.threadId,
        origin: 'customer',
      });
      expect(result.supported).toBe(true);
    }
  });

  it('refuses a malformed state file', () => {
    const file = stateFile();
    writeScriptedState(file, { ...BASE, delivered: 13 });
    expect(() => readScriptedState(file)).toThrow();
    writeScriptedState(file, { ...BASE, seed: '0123' });
    expect(() => readScriptedState(file)).toThrow();
  });
});

describe('scripted listener', () => {
  it('connects, then emits every message once in order, persisting the cursor, up to total', async () => {
    const file = stateFile();
    const { api, seen } = await session(file);
    expect(api.getOwnId()).toBe(SELF);
    api.listener.start({ retryOnClose: false });
    expect(seen.connected).toBe(0); // asynchronous, as a socket
    await vi.waitFor(() => expect(seen.messages).toHaveLength(BASE.total), WAIT);
    expect(seen.connected).toBe(1);
    expect(seen.messages).toEqual(ids(BASE, 0, BASE.total));
    expect(readScriptedState(file).delivered).toBe(BASE.total);
  });

  it('answers a user history request with everything since the overlap before its start', async () => {
    // A previous session delivered 8: this one starts there, its batch from 8 - ceil(0.25 × 8) = 6.
    const file = stateFile({ delivered: 8, intervalMs: 60_000 });
    const { api, seen } = await session(file);
    api.listener.start({ retryOnClose: false });
    await vi.waitFor(() => expect(seen.connected).toBe(1), WAIT);
    api.listener.requestOldMessages(USER, null);
    api.listener.requestOldMessages(GROUP, null);
    await vi.waitFor(() => expect(seen.batches).toHaveLength(2), WAIT);
    expect(seen.batches).toEqual([
      [ids(BASE, 6, 8), USER],
      [[], GROUP], // the script has user threads only
    ]);
    expect(catchUpBatch(readScriptedState(file), 8).map((m) => m.data.msgId)).toEqual(
      ids(BASE, 6, 8),
    );
    expect(catchUpBatch({ ...BASE, delivered: 0 }, 0)).toEqual([]);
    expect(seen.messages).toEqual([]);
  });

  it('keeps its cursor across two instantiations over the same file', async () => {
    const file = stateFile({ intervalMs: 5 });
    const first = await session(file);
    first.api.listener.start({ retryOnClose: false });
    await vi.waitFor(() => expect(first.seen.messages.length).toBeGreaterThanOrEqual(5), WAIT);
    first.api.listener.stop(); // the child is gone (SIGKILL): nothing more from this one
    const delivered = readScriptedState(file).delivered;
    expect(first.seen.messages).toEqual(ids(BASE, 0, delivered));

    const second = await session(file);
    second.api.listener.start({ retryOnClose: false });
    await vi.waitFor(() => expect(second.seen.connected).toBe(1), WAIT);
    second.api.listener.requestOldMessages(USER, null);
    await vi.waitFor(() => expect(second.seen.messages.length).toBe(BASE.total - delivered), WAIT);
    expect(second.seen.messages).toEqual(ids(BASE, delivered, BASE.total));
    expect(first.seen.messages).toHaveLength(delivered);
    const from = delivered - Math.ceil(delivered * BASE.overlap);
    const [batch] = second.seen.batches[0]!;
    expect(batch.slice(0, delivered - from)).toEqual(ids(BASE, from, delivered)); // the overlap
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ delivered: BASE.total });
  });

  it('refuses sends and QR logins (inbound only)', async () => {
    const file = stateFile();
    const client = scriptedSdk(file)({ selfListen: true, checkUpdate: false, logging: false });
    await expect(client.loginQR({ language: 'vi' }, () => undefined)).rejects.toThrow();
    const { api } = await session(file);
    await expect(api.sendMessage('x', '1', USER)).rejects.toThrow();
    await expect(api.findUser('84901234567')).rejects.toThrow('SCRIPTED_INBOUND_ONLY'); // no lookup
  });
});
