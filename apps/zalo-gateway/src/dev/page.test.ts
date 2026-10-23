// The dev page (dev/page.ts): served statically under a strict CSP, no HTML injection sinks, and its
// script run in a vm against a minimal fake DOM, fake timers and a fetch that talks to the real dev
// server (fake supervisor, never Zalo): a session per tab, QR shown and cleared, one send per click,
// an explicit retry reusing the key, `unknown` never resent, polling stopped on errors.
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

const A = {
  tenantId: '0199c000-0000-7000-8000-000000000001',
  channelAccountId: '0199c000-0000-7000-8000-0000000000a1',
};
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
  const views = { current: { state: 'running' as const, session: null, qr: null, ...view } };
  const results: ((r: SendResult) => void)[] = [];
  const supervisor = {
    view: vi.fn<(id: string) => AccountView | undefined>(() => views.current),
    send: vi.fn<(command: SendCommand, attempt?: number) => Promise<SendResult>>(
      () => new Promise((r) => void results.push(r)),
    ),
  };
  server = await startDevServer({
    config: {
      ...{ nodeEnv: 'development', dataDir, accounts: [{ ...A, kind: 'zalo_personal' }] },
      devHttp: { ...DEV_HTTP, origins: DEV_HTTP_ORIGINS },
    },
    ...{ supervisor, log: createGatewayLogger('silent'), wallNow: () => clock.now },
    listen: { host: '127.0.0.1', port: 0 },
  });
  const accessToken = (await readFile(join(dataDir, DEV_TOKEN_FILE), 'utf8')).trim();
  const jar = { cookie: '' }; // the browser's cookie store, shared by the tabs
  const storage = new Map<string, string>(); // one tab's sessionStorage

  /** Loads the page's script in a fresh tab (same cookies; `storage` survives a reload). */
  const open = () => {
    const els = new Map<string, El>();
    const $ = (id: string) => els.get(id) ?? els.set(id, new El()).get(id)!;
    const timeouts = new Map<number, () => void>();
    const intervals = new Map<number, () => void>();
    let ids = 0;
    const fetch = async (
      path: string,
      init: { method: string; headers: Record<string, string>; body?: string },
    ) => {
      const headers = { ...init.headers, ...(jar.cookie ? { cookie: jar.cookie } : {}) };
      if (init.method === 'POST') Object.assign(headers, { origin: ORIGIN });
      const res = await raw(init.method, path, headers, init.body);
      const set = res.headers['set-cookie'] as string[] | undefined;
      if (set) jar.cookie = set[0]!.split(';')[0]!;
      return { status: res.status, json: async () => JSON.parse(res.text) as unknown };
    };
    runInNewContext(PAGES.js.body, {
      document: { getElementById: $, createElement: () => new El() },
      sessionStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
      },
      ...{ fetch, crypto: globalThis.crypto, Date: { now: () => clock.now, parse: Date.parse } },
      Uint8Array, // the host's, for the host's crypto.getRandomValues
      setTimeout: (fn: () => void) => (timeouts.set(++ids, fn), ids),
      clearTimeout: (id: number) => void timeouts.delete(id),
      setInterval: (fn: () => void) => (intervals.set(++ids, fn), ids),
      clearInterval: (id: number) => void intervals.delete(id),
    });
    return {
      $,
      /** Runs the pending timeouts once (the next status poll). */
      poll: () => {
        const due = [...timeouts.values()];
        timeouts.clear();
        for (const fn of due) fn();
      },
      polling: () => timeouts.size,
      tick: () => [...intervals.values()].forEach((fn) => fn()),
      login: async () => {
        $('token').value = ` ${accessToken} `;
        $('login').fire('submit');
        await vi.waitFor(() => expect($('account').value).toBe(A.channelAccountId));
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
  return { open, supervisor, results, views, clock, storage, accessToken, called };
}
const reply = (c: SendCommand, o: Partial<SendResult> & { status: SendResult['status'] }) =>
  ({ ...A, externalMessageId: c.externalMessageId, ...o }) as SendResult;
const sent = (c: SendCommand) =>
  reply(c, { status: 'sent', externalEventId: '7', cliMsgId: '8', sentAt: '2026-10-23T03:00:00Z' });
const failed = (c: SendCommand, error: 'unknown' | 'not_connected', retryable: boolean) =>
  reply(c, { status: 'failed', error, retryable });

describe('dev page', () => {
  it('has no HTML injection sink, inline script/style/handler or external origin', () => {
    const all = Object.values(PAGES)
      .map((p) => p.body)
      .join('\n');
    for (const sink of [
      'innerHTML',
      'outerHTML',
      'insertAdjacentHTML',
      'document.write',
      'eval(',
    ]) {
      expect(all).not.toContain(sink);
    }
    expect(all).not.toMatch(/new Function|https?:\/\/|localStorage/);
    expect(PAGES.html.body).not.toMatch(/\son[a-z]+=|<style|<script>|style=/i);
    expect(PAGES.html.body).toContain('<script src="/app.js"></script>');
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

  it('opens a session with the pasted token (memory only), reused by the tab after a reload', async () => {
    const t = await setup();
    const tab = t.open();
    await tab.login();
    expect(tab.$('token').value).toBe('');
    expect([...t.storage.values()].join()).not.toContain(t.accessToken);
    expect(tab.$('app').hidden).toBe(false);
    expect(tab.$('status').textContent).toContain('Đang chạy');
    const reloaded = t.open(); // no token again: the tab's CSRF token and its cookie
    await vi.waitFor(() => expect(reloaded.$('account').value).toBe(A.channelAccountId));
    expect(reloaded.$('login').hidden).toBe(true);
  });

  it('shows the QR as a PNG data URL with a countdown and clears it on expiry or connect', async () => {
    const t = await setup({ qr: { image: PNG, expiresAt: new Date(T0 + 60_000).toISOString() } });
    const tab = t.open();
    await tab.login();
    await vi.waitFor(() => expect(tab.$('qr').src).toBe(`data:image/png;base64,${PNG}`));
    expect(tab.$('qrBox').hidden).toBe(false);
    expect(tab.$('qrTime').textContent).toContain('60 giây');
    t.clock.now += 60_000;
    tab.tick();
    expect(tab.$('qr').src).toBe('');
    expect(tab.$('qrBox').hidden).toBe(true);

    // A new QR, then connected: cleared by the poll.
    t.clock.now = T0;
    tab.poll();
    await vi.waitFor(() => expect(tab.$('qr').src).not.toBe(''));
    t.views.current = { state: 'running', session: { state: 'connected', reason: null }, qr: null };
    tab.poll();
    await vi.waitFor(() => expect(tab.$('qr').src).toBe(''));
    expect(tab.$('status').textContent).toContain('Đã kết nối');
  });

  it('never shows a QR that is not PNG base64', async () => {
    const qr = { image: '"><img src=x>', expiresAt: new Date(T0 + 60_000).toISOString() };
    const t = await setup({ qr });
    const tab = t.open();
    await tab.login();
    await vi.waitFor(() => expect(t.supervisor.view.mock.calls.length).toBeGreaterThan(1));
    expect(tab.$('qr').src).toBe('');
    expect(tab.$('qrBox').hidden).toBe(true);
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

  it('retries a retryable failure only on "Thử lại", with the same key and the next attempt', async () => {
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
    expect(attempt).toBe(1);
    t.results[1]!(sent(retried));
    await vi.waitFor(() => expect(tab.$('result').textContent).toBe('Đã gửi.'));
    expect(t.supervisor.send).toHaveBeenCalledTimes(2);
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
    await new Promise((r) => setTimeout(r, 50));
    expect(t.supervisor.send).toHaveBeenCalledTimes(1);
  });

  it('stops polling on an error; a lost session asks for the token again', async () => {
    const t = await setup();
    const tab = t.open();
    await tab.login();
    expect(tab.polling()).toBe(1);
    t.supervisor.view.mockImplementation(() => {
      throw new Error('boom');
    });
    tab.poll();
    await vi.waitFor(() => expect(tab.$('status').textContent).toContain('INTERNAL'));
    expect(tab.polling()).toBe(0);

    t.storage.set('zaloDevCsrf', 'stale');
    const other = t.open();
    await vi.waitFor(() => expect(other.$('login').hidden).toBe(false));
    expect(other.$('loginMsg').textContent).toContain('nhập lại mã truy cập');
    expect(t.storage.has('zaloDevCsrf')).toBe(false);
    expect(other.polling()).toBe(0);
  });
});
