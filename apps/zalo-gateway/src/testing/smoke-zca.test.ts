// The file-driven fake zca SDK of `make smoke-zalo` (S2-21d): QR login on a `scan` file, inbound
// files emitted once, sends answered with a msgId and the self echo. No network (invariant 10).
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderPortalCodeMessage } from '@spamkt/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeMessage } from '../channel/normalize.js';
import { QR_EVENT, SDK_OPTIONS, type QrEvent, type ZcaListener } from '../channel/zca-port.js';
import { SMOKE_IMEI, SMOKE_QR_IMAGE, SMOKE_SELF_UID, smokeSdk } from './smoke-zca.js';

type ThreadKind = Parameters<ZcaListener['requestOldMessages']>[0];
const WAIT = { timeout: 5_000, interval: 10 };
const OWN = { imei: SMOKE_IMEI, userAgent: 'smoke/1', cookie: [] } as never;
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
  it('reports SMOKE_SELF_UID by default and the self-uid file override when present', async () => {
    const dir = fresh();
    const client = smokeSdk(dir)(SDK_OPTIONS);
    const api = await client.login(OWN);
    expect(api.getOwnId()).toBe(SMOKE_SELF_UID);
    writeFileSync(join(dir, 'self-uid'), '7100000000000000002\n');
    expect(api.getOwnId()).toBe('7100000000000000002');
  });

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
    expect(events[2]!.data).toMatchObject({ imei: SMOKE_IMEI });
    await expect(client.login(OWN)).resolves.toHaveProperty('listener');
  });

  it('refuses a saved session it did not issue (a real test account), reported, never cleared', async () => {
    const codes: string[] = [];
    const client = smokeSdk(fresh(), (c) => void codes.push(c))(SDK_OPTIONS);
    const real = {
      imei: 'real-device-imei',
      userAgent: 'UA/1',
      cookie: [{ key: 'k', value: 'v' }],
    };
    const refusal = await client.login(real as never).catch((e: Error) => e);
    expect(refusal).toBeInstanceOf(Error);
    // A plain Error: the port maps it to login_failed (transient), never credentials_rejected.
    expect((refusal as Error).name).toBe('Error');
    expect(codes).toEqual(['SCRIPTED_FOREIGN_SESSION']);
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
    const codes: string[] = [];
    const api = await smokeSdk(dir, (c) => void codes.push(c))(SDK_OPTIONS).login(OWN);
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
    writeFileSync(join(dir, 'inbound-83.json'), '{"msgId": "8'); // half-written: no crash
    await expect
      .poll(() => readdirSync(dir).sort(), WAIT)
      .toEqual(['inbound-81.json.done', 'inbound-82.json.bad', 'inbound-83.json.bad']);
    const messages = seen.filter((s) => s[0] === 'message');
    expect(messages).toHaveLength(1); // invalid files are moved aside, never emitted
    expect(codes).toEqual(['SCRIPTED_INBOUND_INVALID', 'SCRIPTED_INBOUND_INVALID']);
    const n = normalizeMessage(SCOPE, messages[0]![1], new Date().toISOString());
    expect(n).toMatchObject({ ok: true, event: { externalEventId: '81', text: 'xin chao' } });
    api.listener.stop();
  });

  it('sends: a fresh msgId, a text-free ledger line; odd sends echo first (spike rule 3)', async () => {
    const dir = fresh();
    const api = await smokeSdk(dir)(SDK_OPTIONS).login(OWN);
    const echoes: unknown[] = [];
    api.listener.on('message', (m) => void echoes.push(m));
    api.listener.start({ retryOnClose: false });
    const first = await api.sendMessage('cam on chi', '91', 0 as ThreadKind);
    const one = String(first.message!.msgId);
    expect(one).toMatch(/^\d+$/);
    expect(echoes).toHaveLength(1); // the echo came before the msgId answer
    expect(echoes[0]).toMatchObject({ isSelf: true, threadId: '91', data: { msgId: one } });
    const second = await api.sendMessage('hen gap lai', '91', 0 as ThreadKind);
    const two = String(second.message!.msgId);
    expect(echoes).toHaveLength(1); // answered first, echoed after
    await expect.poll(() => echoes, WAIT).toHaveLength(2);
    expect(echoes[1]).toMatchObject({ isSelf: true, data: { msgId: two } });
    expect(readFileSync(join(dir, 'sent.jsonl'), 'utf8')).toBe(
      `${JSON.stringify({ msgId: one, threadId: '91' })}\n${JSON.stringify({ msgId: two, threadId: '91' })}\n`,
    );
    api.listener.stop();
  });

  it('writes portal-codes.jsonl only for a portal code text (0600); sent.jsonl stays text-free', async () => {
    const dir = fresh();
    const api = await smokeSdk(dir)(SDK_OPTIONS).login(OWN);
    api.listener.start({ retryOnClose: false });
    await api.sendMessage('cam on chi', '91', 0 as ThreadKind);
    expect(existsSync(join(dir, 'portal-codes.jsonl'))).toBe(false);
    const text = renderPortalCodeMessage('123456');
    const res = await api.sendMessage(text, '92', 0 as ThreadKind);
    const file = join(dir, 'portal-codes.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      msgId: String(res.message!.msgId),
      threadId: '92',
      text,
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const l of readFileSync(join(dir, 'sent.jsonl'), 'utf8').trim().split('\n')) {
      expect(JSON.parse(l)).not.toHaveProperty('text');
    }
    api.listener.stop();
  });

  it('answers getUserInfo from profiles.json (S15-09): entry, stranger, failure', async () => {
    const dir = fresh();
    const api = await smokeSdk(dir)(SDK_OPTIONS).login(OWN);
    // No file: nobody has a profile.
    await expect(api.getUserInfo('91')).resolves.toEqual({ changed_profiles: {} });
    writeFileSync(
      join(dir, 'profiles.json'),
      JSON.stringify({ '91': { phoneNumber: '84900000001', globalId: 'G91' }, '92': {} }),
    );
    await expect(api.getUserInfo('91')).resolves.toEqual({
      changed_profiles: { '91': { userId: '91', phoneNumber: '84900000001', globalId: 'G91' } },
    });
    await expect(api.getUserInfo('92')).resolves.toEqual({
      changed_profiles: { '92': { userId: '92' } },
    });
    await expect(api.getUserInfo('93')).resolves.toEqual({ changed_profiles: {} });
    writeFileSync(join(dir, 'profiles.json'), JSON.stringify({ __fail: true }));
    await expect(api.getUserInfo('91')).rejects.toThrow('fake_failure');
  });

  it('answers findUser from lookups.json (S11-01c): identity, code, malformed, unscripted', async () => {
    const dir = fresh();
    const api = await smokeSdk(dir)(SDK_OPTIONS).login(OWN);
    const unscripted = 'SCRIPTED_LOOKUP_NOT_CONFIGURED';
    await expect(api.findUser('16502530000')).rejects.toThrow(unscripted); // no file
    writeFileSync(
      join(dir, 'lookups.json'),
      JSON.stringify({
        '16502530000': { uid: 'uid-1', globalId: 'global-1' },
        '84912345678': { uid: 'uid-2' },
        '84900000001': { __code: 216 },
        '84900000002': { __malformed: true },
      }),
    );
    const found = {
      avatar: '',
      cover: '',
      status: '',
      gender: 0,
      dob: 0,
      sdob: '',
      bizPkg: {},
      zalo_name: 'Smoke Lookup',
      display_name: 'Smoke Lookup',
    };
    await expect(api.findUser('16502530000')).resolves.toEqual({
      ...found,
      uid: 'uid-1',
      globalId: 'global-1',
    });
    // No globalId scripted: the field is absent, not null.
    await expect(api.findUser('84912345678')).resolves.toStrictEqual({ ...found, uid: 'uid-2' });
    await expect(api.findUser('84900000001')).rejects.toMatchObject({ code: 216 });
    await expect(api.findUser('84900000002')).resolves.toStrictEqual({});
    await expect(api.findUser('84900000009')).rejects.toThrow(unscripted); // no entry
  });
});
