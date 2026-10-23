// The dev page (dev/page.ts): served statically under a strict CSP, no HTML injection sinks, and its
// script run in a vm against a minimal fake DOM, fake timers and a fetch that talks to the real dev
// server (fake supervisor, never Zalo): one session shared by the tabs, QR shown and cleared (stale
// requests dropped), one send per click, an explicit retry on the same account reusing the key,
// `unknown` never resent, polling backed off on server faults, 403 codes told apart.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import type { SendCommand, SendResult } from '@spamkt/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEV_HTTP, DEV_HTTP_ORIGINS } from '../config.js';
import { createGatewayLogger } from '../logger.js';
import type { AccountView } from '../supervisor/supervisor.js';
import { PAGES } from './page.js';
import { DEV_TOKEN_FILE, startDevServer } from './server.js';

const TENANT = '0199c000-0000-7000-8000-000000000001';
const A_ID = '0199c000-0000-7000-8000-0000000000a1';
const B_ID = '0199c000-0000-7000-8000-0000000000b1';
const HOST = '127.0.0.1:58080';
const ORIGIN = `http://${HOST}`;
const PNG = 'iVBORw0KGgoAAAANSUhEUgQRPNG==';
const T0 = Date.parse('2026-10-23T03:00:00.000Z');

let server: Awaited<ReturnType<typeof startDevServer>> | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await server?.close();
  server = null;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

type Raw = { status: number; headers: Record<string, unknown>; text: string };
const raw = (method: string, path: string, headers: Record<string, string>, body?: string) =>
  new Promise<Raw>((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: server!.port, method, path, headers: { host: HOST, ...headers } },
      (res) => {
        let text = '';
        res.on('data', (c: Buffer) => (text += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });

class El {
  textContent = '';
  value = '';
  hidden = false;
  disabled = false;
  src = '';
  options: El[] = [];
  listeners = new Map<string, ((e: unknown) => unknown)[]>();
  addEventListener(type: string, fn: (e: unknown) => unknown) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeAttribute(name: string) {
    if (name === 'src') this.src = '';
  }
  append(option: El) {
    this.options.push(option);
    this.value ||= option.value; // a select shows its first option
  }
  fire(type: string) {
    for (const fn of this.listeners.get(type) ?? []) void fn({ preventDefault: () => undefined });
  }
}

async function setup(view: Partial<AccountView> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dev-page-'));
  dirs.push(dataDir);
  const clock = { now: T0 };
  const idle = { state: 'running' as const, session: null, qr: null };
  const views: Record<string, AccountView> = { [A_ID]: { ...idle, ...view }, [B_ID]: idle };
  const results: ((r: SendResult) => void)[] = [];
  const supervisor = {
    view: vi.fn<(id: string) => AccountView | undefined>((id) => views[id]),
    send: vi.fn<(command: SendCommand, attempt?: number) => Promise<SendResult>>(
      () => new Promise((r) => void results.push(r)),
    ),
  };
  const accounts = [A_ID, B_ID].map((id) => ({
    tenantId: TENANT,
    channelAccountId: id,
    kind: 'zalo_personal' as const,
  }));
  server = await startDevServer({
    config: {
      ...{ nodeEnv: 'development', dataDir, accounts },
      devHttp: { ...DEV_HTTP, origins: DEV_HTTP_ORIGINS },
    },
    ...{ supervisor, log: createGatewayLogger('silent'), wallNow: () => clock.now },
    listen: { host: '127.0.0.1', port: 0 },
  });
  const accessToken = (await readFile(join(dataDir, DEV_TOKEN_FILE), 'utf8')).trim();
  const jar = { cookie: '' }; // the browser's cookie store, shared by the tabs
  const storage = new Map<string, string>(); // the origin's localStorage, shared by the tabs
  const paths: string[] = []; // every request path, all tabs
  const gate = { qr: null as Promise<void> | null }; // holds the /qr requests while set

  /** Loads the page's script in a new tab (same cookies and localStorage). */
  const open = (o: { host?: string } = {}) => {
    const els = new Map<string, El>();
    const $ = (id: string) => els.get(id) ?? els.set(id, new El()).get(id)!;
    const timeouts = new Map<number, () => void>();
    const intervals = new Map<number, () => void>();
    const delays: number[] = [];
    let ids = 0;
    const fetch = async (
      path: string,
      init: { method: string; headers: Record<string, string>; body?: string },
    ) => {
      paths.push(path);
      if (path.endsWith('/qr')) await gate.qr;
      const headers = { ...init.headers, ...(jar.cookie ? { cookie: jar.cookie } : {}) };
      if (o.host) Object.assign(headers, { host: o.host });
      if (init.method === 'POST') Object.assign(headers, { origin: ORIGIN });
      const res = await raw(init.method, path, headers, init.body);
      const set = res.headers['set-cookie'] as string[] | undefined;
      if (set) jar.cookie = set[0]!.split(';')[0]!;
      return { status: res.status, json: async () => JSON.parse(res.text) as unknown };
    };
    runInNewContext(PAGES.js.body, {
      document: { getElementById: $, createElement: () => new El() },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
      },
      ...{ fetch, crypto: globalThis.crypto, Date: { now: () => clock.now, parse: Date.parse } },
      Uint8Array, // the host's, for the host's crypto.getRandomValues
      setTimeout: (fn: () => void, ms: number) => (delays.push(ms), timeouts.set(++ids, fn), ids),
      clearTimeout: (id: number) => void timeouts.delete(id),
      setInterval: (fn: () => void) => (intervals.set(++ids, fn), ids),
      clearInterval: (id: number) => void intervals.delete(id),
    });
    return {
      $,
      delays,
      /** Runs the pending timeouts once (the next status poll). */
      poll: () => {
        const due = [...timeouts.values()];
        timeouts.clear();
        for (const fn of due) fn();
      },
      polling: () => timeouts.size,
      ticking: () => intervals.size,
      tick: () => [...intervals.values()].forEach((fn) => fn()),
      login: async () => {
        $('token').value = ` ${accessToken} `;
        $('login').fire('submit');
        await vi.waitFor(() => expect($('account').value).toBe(A_ID));
      },
      choose: (id: string) => {
        $('account').value = id;
        $('account').fire('change');
      },
      submit: (text = 'Tin thu nghiem') => {
        $('threadType').value = 'user';
        $('threadId').value = '123456789';
        $('text').value = text;
        $('sendForm').fire('submit');
      },
    };
  };
  const called = (n: number) =>
    vi.waitFor(() => expect(supervisor.send).toHaveBeenCalledTimes(n), { timeout: 5_000 });
  const settle = () => new Promise((r) => setTimeout(r, 50));
  return {
    ...{ open, supervisor, results, views, clock, storage, accessToken, called, paths, gate },
    settle,
  };
}
const reply = (c: SendCommand, o: Partial<SendResult> & { status: SendResult['status'] }) =>
  ({
    tenantId: TENANT,
    channelAccountId: c.channelAccountId,
    externalMessageId: c.externalMessageId,
    ...o,
  }) as SendResult;
const sent = (c: SendCommand) =>
  reply(c, { status: 'sent', externalEventId: '7', cliMsgId: '8', sentAt: '2026-10-23T03:00:00Z' });
const failed = (c: SendCommand, error: 'unknown' | 'not_connected', retryable: boolean) =>
  reply(c, { status: 'failed', error, retryable });
const qrFor = (ms: number) => ({ image: PNG, expiresAt: new Date(T0 + ms).toISOString() });

describe('dev page', () => {
  it('has no HTML injection sink, inline script/style/handler or external origin', () => {
    const all = Object.values(PAGES)
      .map((p) => p.body)
      .join('\n');
    for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write']) {
      expect(all).not.toContain(sink);
    }
    expect(all).not.toMatch(/eval\(|new Function|https?:\/\//);
    expect(PAGES.html.body).not.toMatch(/\son[a-z]+=|<style|<script>|style=/i);
    expect(PAGES.html.body).toContain('<script src="/app.js"></script>');
  });

  it('really hides [hidden] elements: the rule wins over every display rule', () => {
    // Author CSS (button{display:inline-block}) beats the UA's [hidden]{display:none}.
    expect(PAGES.css.body).toContain('[hidden]{display:none!important}');
    expect(PAGES.css.body.match(/!important/g)).toHaveLength(1);
    expect(PAGES.html.body).toMatch(/<button id="retry"[^>]* hidden>/);
  });

  it('is served without a session, under a strict CSP, no-store and DENY framing', async () => {
    await setup();
    for (const [path, type] of [
      ['/', 'text/html'],
      ['/app.js', 'text/javascript'],
      ['/app.css', 'text/css'],
    ] as const) {
      const res = await raw('GET', path, {});
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe(`${type}; charset=utf-8`);
      expect(res.headers).toMatchObject({
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      const csp = String(res.headers['content-security-policy']);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain('unsafe');
    }
    expect((await raw('GET', '/', { host: 'evil.example' })).status).toBe(403);
    expect((await raw('POST', '/', { origin: ORIGIN })).status).toBe(404);
  });

  it('opens one session with the pasted token (memory only), shared by every tab', async () => {
    const t = await setup();
    const tab = t.open();
    await tab.login();
    expect(tab.$('token').value).toBe('');
    expect([...t.storage.values()].join()).not.toContain(t.accessToken);
    expect(tab.$('app').hidden).toBe(false);
    expect(tab.$('status').textContent).toContain('Đang chạy');
    const other = t.open(); // a second tab or a reload: no token again
    await vi.waitFor(() => expect(other.$('account').value).toBe(A_ID));
    expect(other.$('login').hidden).toBe(true);
    tab.poll(); // the first tab keeps working alongside
    other.poll();
    await t.settle();
    for (const x of [tab, other]) {
      expect(x.$('login').hidden).toBe(true);
      expect(x.polling()).toBe(1);
    }
  });

  it('shows the QR as a PNG data URL with a countdown, cleared on expiry or connect', async () => {
    const t = await setup({ qr: qrFor(60_000) });
    const tab = t.open();
    await tab.login();
    await vi.waitFor(() => expect(tab.$('qr').src).toBe(`data:image/png;base64,${PNG}`));
    expect(tab.$('qrBox').hidden).toBe(false);
    expect(tab.$('qrTime').textContent).toContain('60 giây');
    t.clock.now += 60_000;
    tab.tick();
    expect(tab.$('qr').src).toBe('');
    expect(tab.$('qrBox').hidden).toBe(true);
    expect(tab.ticking()).toBe(0);

    // The same expired QR still listed: never fetched again.
    const fetched = () => t.paths.filter((p) => p.endsWith('/qr')).length;
    expect(fetched()).toBe(1);
    for (let i = 0; i < 3; i++) {
      tab.poll();
      await t.settle();
    }
    expect(fetched()).toBe(1);
    expect(tab.$('qr').src).toBe('');

    // A new QR, then connected: cleared by the poll.
    t.views[A_ID] = { state: 'running', session: null, qr: qrFor(180_000) };
    tab.poll();
    await vi.waitFor(() => expect(tab.$('qr').src).not.toBe(''));
    t.views[A_ID] = {
      ...{ state: 'running', qr: qrFor(180_000) },
      session: { state: 'connected', reason: null },
    };
    tab.poll();
    await vi.waitFor(() => expect(tab.$('qr').src).toBe(''));
    expect(tab.$('status').textContent).toContain('Đã kết nối');
  });

  it('never shows a QR that is not PNG base64', async () => {
    const t = await setup({ qr: { ...qrFor(60_000), image: '"><img src=x>' } });
    const tab = t.open();
    await tab.login();
    await vi.waitFor(() => expect(t.paths.some((p) => p.endsWith('/qr'))).toBe(true));
    await t.settle();
    expect(tab.$('qr').src).toBe('');
    expect(tab.$('qrBox').hidden).toBe(true);
  });

  it('drops a QR request still in flight after an account switch or a sign-out', async () => {
    const t = await setup({ qr: qrFor(60_000) });
    const tab = t.open();
    let release = () => {};
    t.gate.qr = new Promise((r) => (release = r));
    await tab.login();
    await vi.waitFor(() => expect(t.paths.some((p) => p.endsWith('/qr'))).toBe(true));
    tab.choose(B_ID); // B has no QR
    await vi.waitFor(() => expect(tab.polling()).toBe(1)); // B's status shown, next poll set
    release();
    await t.settle();
    expect(tab.$('qr').src).toBe('');
    expect(tab.ticking()).toBe(0);

    // Back on A, the QR request in flight; then the session is lost.
    t.gate.qr = new Promise((r) => (release = r));
    tab.choose(A_ID);
    await vi.waitFor(() => expect(t.paths.filter((p) => p.endsWith('/qr'))).toHaveLength(2));
    t.storage.set('zaloDevCsrf', 'stale');
    tab.choose(A_ID); // its status poll fails: CSRF_INVALID
    await vi.waitFor(() => expect(tab.$('login').hidden).toBe(false));
    release();
    await t.settle();
    expect(tab.$('qr').src).toBe('');
    expect(tab.ticking()).toBe(0);
    expect(tab.polling()).toBe(0);
  });

  it('sends once per click while in flight; a new click is a new key', async () => {
    const t = await setup();
    const tab = t.open();
    await tab.login();
    tab.submit();
    await t.called(1);
    expect(tab.$('send').disabled).toBe(true);
    tab.submit(); // repeated clicks while in flight
    tab.submit();
    const [first, attempt] = t.supervisor.send.mock.calls[0]!;
    expect(attempt).toBe(0);
    t.results[0]!(sent(first));
    await vi.waitFor(() => expect(tab.$('result').textContent).toBe('Đã gửi.'));
    expect(tab.$('send').disabled).toBe(false);
    expect(t.supervisor.send).toHaveBeenCalledTimes(1);
    tab.submit();
    await t.called(2);
    const [second, again] = t.supervisor.send.mock.calls[1]!;
    expect(second.externalMessageId).not.toBe(first.externalMessageId);
    expect(second.externalMessageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab]/);
    expect(again).toBe(0);
  });

  it('retries a retryable failure only on "Thử lại": same account, key, next attempt', async () => {
    const t = await setup();
    const tab = t.open();
    await tab.login();
    tab.submit();
    await t.called(1);
    const [command] = t.supervisor.send.mock.calls[0]!;
    t.results[0]!(failed(command, 'not_connected', true));
    await vi.waitFor(() => expect(tab.$('retry').hidden).toBe(false));
    expect(tab.$('result').textContent).toContain('not_connected');
    tab.poll();
    expect(t.supervisor.send).toHaveBeenCalledTimes(1); // nothing automatic
    tab.$('retry').fire('click');
    tab.$('retry').fire('click');
    await t.called(2);
    const [retried, attempt] = t.supervisor.send.mock.calls[1]!;
    expect(retried.externalMessageId).toBe(command.externalMessageId);
    expect(retried.channelAccountId).toBe(A_ID);
    expect(attempt).toBe(1);
    t.results[1]!(sent(retried));
    await vi.waitFor(() => expect(tab.$('result').textContent).toBe('Đã gửi.'));
    expect(t.supervisor.send).toHaveBeenCalledTimes(2);
  });

  it('cancels the retry when the account changes, even for a send still in flight', async () => {
    const t = await setup();
    const tab = t.open();
    await tab.login();
    tab.submit();
    await t.called(1);
    t.results[0]!(failed(t.supervisor.send.mock.calls[0]![0], 'not_connected', true));
    await vi.waitFor(() => expect(tab.$('retry').hidden).toBe(false));
    tab.choose(B_ID);
    expect(tab.$('retry').hidden).toBe(true);
    tab.$('retry').fire('click');
    tab.choose(A_ID);
    expect(tab.$('retry').hidden).toBe(true); // not restored either

    tab.submit(); // on A; switched to B while in flight
    await t.called(2);
    tab.choose(B_ID);
    t.results[1]!(failed(t.supervisor.send.mock.calls[1]![0], 'not_connected', true));
    await vi.waitFor(() => expect(tab.$('send').disabled).toBe(false));
    expect(tab.$('retry').hidden).toBe(true);
    tab.$('retry').fire('click');
    await t.settle();
    expect(t.supervisor.send).toHaveBeenCalledTimes(2);
    expect(t.supervisor.send.mock.calls.map(([c]) => c.channelAccountId)).toEqual([A_ID, A_ID]);
  });

  it('never resends an unknown outcome and offers no retry', async () => {
    const t = await setup();
    const tab = t.open();
    await tab.login();
    tab.submit();
    await t.called(1);
    t.results[0]!(failed(t.supervisor.send.mock.calls[0]![0], 'unknown', false));
    await vi.waitFor(() => expect(tab.$('result').textContent).toContain('không tự gửi lại'));
    expect(tab.$('result').textContent).toContain('kiểm tra trên điện thoại');
    expect(tab.$('retry').hidden).toBe(true);
    tab.$('retry').fire('click');
    tab.poll();
    tab.tick();
    await t.settle();
    expect(t.supervisor.send).toHaveBeenCalledTimes(1);
  });

  it('backs off on server faults (3 s up to 30 s), keeping the last state, then recovers', async () => {
    const t = await setup({ qr: qrFor(60_000) });
    const tab = t.open();
    await tab.login();
    await vi.waitFor(() => expect(tab.$('qr').src).not.toBe(''));
    t.supervisor.view.mockImplementation(() => {
      throw new Error('boom');
    });
    const before = tab.delays.length;
    for (let i = 0; i < 6; i++) {
      tab.poll();
      await vi.waitFor(() => expect(tab.delays.length).toBe(before + i + 1));
    }
    expect(tab.delays.slice(before)).toEqual([3000, 6000, 12000, 24000, 30000, 30000]);
    expect(tab.$('conn').textContent).toContain('Đang mất kết nối tới server (INTERNAL)');
    expect(tab.$('status').textContent).toContain('Đang chạy'); // the last state stays
    expect(tab.$('qr').src).not.toBe(''); // the QR being scanned too
    expect(tab.$('login').hidden).toBe(true);

    t.supervisor.view.mockImplementation((id) => t.views[id]);
    tab.poll();
    await vi.waitFor(() => expect(tab.$('conn').textContent).toBe(''));
    expect(tab.delays.at(-1)).toBe(3000);
  });

  it('asks for the token again only for a lost session; a refused Host is a config error', async () => {
    const t = await setup();
    const tab = t.open();
    await tab.login();

    const wrong = t.open({ host: 'localhost:9999' }); // the page opened on an address not allowed
    await vi.waitFor(() => expect(wrong.$('conn').textContent).toContain('HOST_REJECTED'));
    expect(wrong.$('conn').textContent).toContain('ZALO_DEV_HTTP_ORIGIN');
    expect(wrong.$('login').hidden).toBe(true);
    expect(wrong.polling()).toBe(0); // stopped: a reload after fixing the address
    expect(t.storage.has('zaloDevCsrf')).toBe(true); // the session stays
    wrong.submit();
    await vi.waitFor(() => expect(wrong.$('result').textContent).toContain('HOST_REJECTED'));
    expect(wrong.$('login').hidden).toBe(true);

    t.storage.set('zaloDevCsrf', 'stale');
    const other = t.open();
    await vi.waitFor(() => expect(other.$('login').hidden).toBe(false));
    expect(other.$('loginMsg').textContent).toContain('nhập lại mã truy cập');
    expect(t.storage.has('zaloDevCsrf')).toBe(false);
    expect(other.polling()).toBe(0);
    const bad = t.open({ host: 'localhost:9999' });
    bad.$('token').value = t.accessToken;
    bad.$('login').fire('submit');
    await vi.waitFor(() => expect(bad.$('loginMsg').textContent).toContain('ZALO_DEV_HTTP_ORIGIN'));
    expect(t.supervisor.send).not.toHaveBeenCalled();
  });
});
