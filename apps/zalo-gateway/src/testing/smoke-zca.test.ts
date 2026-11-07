// The file-driven fake zca SDK of `make smoke-zalo` (S2-21d): QR login on a `scan` file, inbound
// files emitted once, sends answered with a msgId and the self echo. No network (invariant 10).
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeMessage } from '../channel/normalize.js';
import { QR_EVENT, SDK_OPTIONS, type QrEvent, type ZcaListener } from '../channel/zca-port.js';
import { SMOKE_QR_IMAGE, SMOKE_SELF_UID, smokeSdk } from './smoke-zca.js';

type ThreadKind = Parameters<ZcaListener['requestOldMessages']>[0];
const WAIT = { timeout: 5_000, interval: 10 };
const SCOPE = {
  tenantId: '0199e000-0000-7000-8000-000000000001',
  channelAccountId: '0199e000-0000-7000-8000-0000000000a1',
  selfUid: SMOKE_SELF_UID,
};
const dirs: string[] = [];
const fresh = () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'smoke-zca-')), 'account');
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(join(d, '..'), { recursive: true, force: true });
});

describe('smokeSdk', () => {
  it('shows a QR, waits for the scan file, then logs in with synthetic credentials', async () => {
    const dir = fresh();
    const client = smokeSdk(dir)(SDK_OPTIONS);
    const events: QrEvent[] = [];
    let done = false;
    const login = client.loginQR({ language: 'vi' }, (e) => void events.push(e));
    void login.then(() => (done = true));
    expect(events.map((e) => e.type)).toEqual([QR_EVENT.QRCodeGenerated]);
    expect(events[0]!.data).toEqual({ image: SMOKE_QR_IMAGE });
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false);
    writeFileSync(join(dir, 'scan'), '');
    const api = await login;
    expect(events.map((e) => e.type)).toEqual([
      QR_EVENT.QRCodeGenerated,
      QR_EVENT.QRCodeScanned,
      QR_EVENT.GotLoginInfo,
    ]);
    expect(existsSync(join(dir, 'scan'))).toBe(false);
    expect(api.getOwnId()).toBe(SMOKE_SELF_UID);
    await expect(client.login({} as never)).resolves.toHaveProperty('listener');
  });

  it('aborting the QR rejects the login', async () => {
    const client = smokeSdk(fresh())(SDK_OPTIONS);
    let abort: (() => unknown) | undefined;
    const login = client.loginQR({ language: 'vi' }, (e) => void (abort = e.actions?.abort));
    abort!();
    await expect(login).rejects.toThrow('SMOKE_QR_ABORTED');
  });

  it('connects, answers history with an empty batch, emits each inbound file once', async () => {
    const dir = fresh();
    const api = await smokeSdk(dir)(SDK_OPTIONS).login({} as never);
    const seen: unknown[][] = [];
    for (const name of ['connected', 'old_messages', 'message'])
      api.listener.on(name, (...args) => void seen.push([name, ...args]));
    api.listener.start({ retryOnClose: false });
    await expect.poll(() => seen.map((s) => s[0]), WAIT).toContain('connected');
    api.listener.requestOldMessages(0 as ThreadKind);
    await expect
      .poll(() => seen.find((s) => s[0] === 'old_messages'), WAIT)
      .toEqual(['old_messages', [], 0]);
    const inbound = { msgId: '81', uid: '91', text: 'xin chao' };
    writeFileSync(join(dir, 'inbound-81.json'), JSON.stringify(inbound));
    writeFileSync(join(dir, 'inbound-82.json'), JSON.stringify({ ...inbound, extra: 1 }));
    await expect
      .poll(() => readdirSync(dir).sort(), WAIT)
      .toEqual(['inbound-81.json.done', 'inbound-82.json.done']);
    const messages = seen.filter((s) => s[0] === 'message');
    expect(messages).toHaveLength(1); // the invalid file is consumed, never emitted
    const n = normalizeMessage(SCOPE, messages[0]![1], new Date().toISOString());
    expect(n).toMatchObject({ ok: true, event: { externalEventId: '81', text: 'xin chao' } });
    api.listener.stop();
  });

  it('sends: a fresh msgId, a text-free ledger line, then the self echo', async () => {
    const dir = fresh();
    const api = await smokeSdk(dir)(SDK_OPTIONS).login({} as never);
    const echoes: unknown[] = [];
    api.listener.on('message', (m) => void echoes.push(m));
    api.listener.start({ retryOnClose: false });
    const { message } = await api.sendMessage('cam on chi', '91', 0 as ThreadKind);
    const msgId = String(message!.msgId);
    expect(msgId).toMatch(/^\d+$/);
    expect(readFileSync(join(dir, 'sent.jsonl'), 'utf8')).toBe(
      `${JSON.stringify({ msgId, threadId: '91' })}\n`,
    );
    await expect.poll(() => echoes, WAIT).toHaveLength(1);
    expect(echoes[0]).toMatchObject({ isSelf: true, threadId: '91', data: { msgId } });
    api.listener.stop();
  });
});
