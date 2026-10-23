// The development server against a fake supervisor on 127.0.0.1:0 (never Zalo): refused outside
// development, Host/Origin/session/CSRF checks, bounded input, no-store everywhere, the QR only
// while the supervisor has one, sends deduplicated by idempotency key and only via supervisor.send,
// stable codes, and logs without message text, QR or cookies.
import { request } from 'node:http';
import type { SendCommand, SendResult } from '@spamkt/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEV_HTTP } from '../config.js';
import { createGatewayLogger } from '../logger.js';
import type { AccountView } from '../supervisor/supervisor.js';
import { type DevServer, DevServerError, MAX_BODY_BYTES, startDevServer } from './server.js';

const TENANT = '0199c000-0000-7000-8000-000000000001';
const A = { tenantId: TENANT, channelAccountId: '0199c000-0000-7000-8000-0000000000a1' };
const OTHER = '0199c000-0000-7000-8000-0000000000ff';
const QR_IMAGE = 'iVBORw0KGgoAAAANSUhEUgSECRETQR==';
const TEXT = 'Noi dung tin thu nghiem';
const KEY = '0199c000-0000-7000-8000-00000000e001';
const config = {
  nodeEnv: 'development' as const,
  devHttp: DEV_HTTP,
  accounts: [{ ...A, kind: 'zalo_personal' as const }],
};

type Reply = { status: number; headers: Record<string, unknown>; body: Record<string, unknown> };
let server: DevServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

async function setup(view: Partial<AccountView> = {}) {
  const lines: string[] = [];
  const log = createGatewayLogger('trace', { write: (line: string) => void lines.push(line) });
  const results: ((r: SendResult) => void)[] = [];
  const supervisor = {
    view: vi.fn((id: string) =>
      id === A.channelAccountId
        ? { state: 'running' as const, session: null, qr: null, ...view }
        : undefined,
    ),
    send: vi.fn<(command: SendCommand) => Promise<SendResult>>(
      () => new Promise((r) => void results.push(r)),
    ),
  };
  server = await startDevServer({
    config,
    supervisor,
    log,
    listen: { host: '127.0.0.1', port: 0 },
  });
  const host = `127.0.0.1:${server.port}`;
  const origin = `http://${host}`;
  const call = (
    method: string,
    path: string,
    o: { headers?: Record<string, string>; body?: string } = {},
  ) =>
    new Promise<Reply>((resolve, reject) => {
      const headers = { host, ...o.headers };
      const req = request(
        { host: '127.0.0.1', port: server!.port, method, path, headers },
        (res) => {
          let text = '';
          res.on('data', (c: Buffer) => (text += c.toString()));
          res.on('end', () =>
            resolve({ status: res.statusCode!, headers: res.headers, body: JSON.parse(text) }),
          );
        },
      );
      req.on('error', reject);
      req.end(o.body);
    });
  const login = async () => {
    const res = await call('POST', '/api/session', { headers: { origin } });
    const cookie = String((res.headers['set-cookie'] as string[])[0]).split(';')[0]!;
    return { cookie, 'x-csrf-token': String(res.body.csrfToken) };
  };
  const send = (auth: Record<string, string>, body: unknown, extra: Record<string, string> = {}) =>
    call('POST', `/api/accounts/${A.channelAccountId}/send`, {
      headers: { ...auth, origin, 'content-type': 'application/json', ...extra },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { call, login, send, supervisor, results, lines, origin, host };
}
const sendBody = (o: Record<string, unknown> = {}) => ({
  idempotencyKey: KEY,
  threadType: 'user',
  threadId: '123456789',
  text: TEXT,
  ...o,
});
const sentResult = (c: SendCommand): SendResult => ({
  status: 'sent',
  ...A,
  externalMessageId: c.externalMessageId,
  externalEventId: '777',
  cliMsgId: '888',
  sentAt: '2026-10-23T03:00:00.000Z',
});
const flush = () => new Promise((r) => setTimeout(r, 20));

describe('startDevServer', () => {
  it('refuses to start outside development or with ZALO_DEV_HTTP off', async () => {
    const log = createGatewayLogger('silent');
    const supervisor = { view: vi.fn(), send: vi.fn() };
    for (const c of [
      { ...config, nodeEnv: 'test' as const },
      { ...config, nodeEnv: 'production' as const },
      { ...config, devHttp: null },
    ]) {
      await expect(startDevServer({ config: c, supervisor, log })).rejects.toBeInstanceOf(
        DevServerError,
      );
    }
  });

  it('checks Host on every request and Origin on POST (or any foreign Origin)', async () => {
    const t = await setup();
    const port = t.host.split(':')[1]!;
    for (const host of ['evil.example', `evil.example:${port}`, 'localhost:1', `[::1]:${port}`]) {
      const res = await t.call('POST', '/api/session', { headers: { host, origin: t.origin } });
      expect(res).toMatchObject({ status: 403, body: { code: 'HOST_REJECTED' } });
    }
    const localhost = { host: `localhost:${port}`, origin: `http://localhost:${port}` };
    expect((await t.call('POST', '/api/session', { headers: localhost })).status).toBe(200);
    const origins: Record<string, string>[] = [
      {},
      { origin: 'http://evil.example' },
      { origin: 'null' },
    ];
    for (const headers of origins) {
      const res = await t.call('POST', '/api/session', { headers });
      expect(res).toMatchObject({ status: 403, body: { code: 'ORIGIN_REJECTED' } });
    }
    const auth = await t.login();
    const foreign = { ...auth, origin: 'http://evil.example' };
    expect((await t.call('GET', '/api/accounts', { headers: foreign })).body).toEqual({
      code: 'ORIGIN_REJECTED',
    });
    expect((await t.call('PUT', '/api/accounts')).status).toBe(405);
    expect((await t.call('GET', `/api/${'x'.repeat(300)}`)).status).toBe(414);
  });

  it('needs the session cookie and its CSRF token; every response is no-store', async () => {
    const t = await setup();
    const res = await t.call('POST', '/api/session', { headers: { origin: t.origin } });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(String((res.headers['set-cookie'] as string[])[0])).toMatch(
      /^zalo_dev_sid=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/api; Max-Age=43200$/,
    );
    const auth = await t.login();
    const cases = [
      [{}, 401, 'SESSION_REQUIRED'],
      [{ cookie: 'zalo_dev_sid=forged' }, 401, 'SESSION_REQUIRED'],
      [{ cookie: auth.cookie }, 403, 'CSRF_INVALID'],
      [{ cookie: auth.cookie, 'x-csrf-token': 'wrong' }, 403, 'CSRF_INVALID'],
    ] as const;
    for (const [headers, status, code] of cases) {
      const r = await t.call('GET', '/api/accounts', { headers });
      expect(r).toMatchObject({ status, body: { code } });
      expect(r.headers['cache-control']).toBe('no-store');
    }
    const ok = await t.call('GET', '/api/accounts', { headers: auth });
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body).toEqual({
      accounts: [{ ...A, state: 'running', session: null, reason: null, qrExpiresAt: null }],
    });
    expect((await t.call('GET', '/nope', { headers: auth })).body).toEqual({ code: 'NOT_FOUND' });
  });

  it('returns the QR only while the supervisor holds one, only for configured accounts', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const t = await setup({ qr: { image: QR_IMAGE, expiresAt } });
    const auth = await t.login();
    const list = await t.call('GET', '/api/accounts', { headers: auth });
    expect(JSON.stringify(list.body)).not.toContain(QR_IMAGE);
    expect(list.body).toMatchObject({ accounts: [{ qrExpiresAt: expiresAt }] });
    const path = `/api/accounts/${A.channelAccountId.toUpperCase()}/qr`;
    expect((await t.call('GET', path, { headers: auth })).body).toEqual({
      image: QR_IMAGE,
      expiresAt,
    });
    expect((await t.call('GET', path)).status).toBe(401); // never without the session
    for (const id of [OTHER, 'not-a-uuid']) {
      const r = await t.call('GET', `/api/accounts/${id}/qr`, { headers: auth });
      expect(r).toMatchObject({ status: 404, body: { code: 'ACCOUNT_NOT_FOUND' } });
    }
    t.supervisor.view.mockReturnValue({ state: 'running', session: null, qr: null });
    const gone = await t.call('GET', path, { headers: auth });
    expect(gone).toMatchObject({ status: 404, body: { code: 'QR_NOT_AVAILABLE' } });
    expect(t.lines.join('')).not.toContain(QR_IMAGE);
  });

  it('sends once per idempotency key through the supervisor, as a manual staff text', async () => {
    const t = await setup();
    const auth = await t.login();
    const first = t.send(auth, sendBody());
    const again = t.send(auth, sendBody({ idempotencyKey: KEY.toUpperCase() })); // repeated click
    await flush();
    expect(t.supervisor.send).toHaveBeenCalledTimes(1);
    const command = t.supervisor.send.mock.calls[0]![0];
    expect(command).toEqual({
      ...A,
      externalMessageId: KEY,
      origin: 'staff',
      priority: 'manual',
      threadType: 'user',
      threadId: '123456789',
      content: { type: 'text', text: TEXT },
      quoteMsgId: null,
    });
    t.results[0]!(sentResult(command));
    expect(await first).toMatchObject({ status: 200, body: { status: 'sent' } });
    expect((await again).body).toEqual({ status: 'sent' });
    expect((await t.send(auth, sendBody())).body).toEqual({ status: 'sent' }); // answered: same
    const conflict = await t.send(auth, sendBody({ text: 'another' }));
    expect(conflict).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(t.supervisor.send).toHaveBeenCalledTimes(1);
    expect(t.lines.join('')).not.toContain(TEXT);
    expect(t.lines.join('')).not.toContain(auth.cookie.split('=')[1]!);
  });

  it('reports an ambiguous result as unknown and a known failure with its code', async () => {
    const t = await setup();
    const auth = await t.login();
    const key2 = '0199c000-0000-7000-8000-00000000e002';
    const unknown = t.send(auth, sendBody());
    const limited = t.send(auth, sendBody({ idempotencyKey: key2 }));
    await flush();
    const [[c1], [c2]] = t.supervisor.send.mock.calls as [[SendCommand], [SendCommand]];
    const fail = (c: SendCommand, error: 'unknown' | 'rate_limited', retryable: boolean) =>
      ({
        status: 'failed',
        ...A,
        externalMessageId: c.externalMessageId,
        error,
        retryable,
      }) as const;
    t.results[0]!(fail(c1, 'unknown', false));
    t.results[1]!(fail(c2, 'rate_limited', true));
    expect((await unknown).body).toEqual({ status: 'unknown' });
    expect((await limited).body).toEqual({
      status: 'failed',
      error: 'rate_limited',
      retryable: true,
    });
    expect((await t.send(auth, sendBody())).body).toEqual({ status: 'unknown' }); // never resent
    expect(t.supervisor.send).toHaveBeenCalledTimes(2);
  });

  it('refuses invalid, oversized or non-JSON input before any send', async () => {
    const t = await setup();
    const auth = await t.login();
    const bad = [
      [sendBody({ text: '   ' }), 400, 'INVALID_REQUEST'],
      [sendBody({ text: 'x'.repeat(4001) }), 400, 'INVALID_REQUEST'],
      [sendBody({ idempotencyKey: 'abc' }), 400, 'INVALID_REQUEST'],
      [sendBody({ extra: 1 }), 400, 'INVALID_REQUEST'],
      [sendBody({ threadType: 'page' }), 400, 'INVALID_REQUEST'],
      ['{not json', 400, 'INVALID_JSON'],
      [JSON.stringify(sendBody({ text: 'x'.repeat(MAX_BODY_BYTES) })), 413, 'PAYLOAD_TOO_LARGE'],
    ] as const;
    for (const [body, status, code] of bad) {
      expect(await t.send(auth, body)).toMatchObject({ status, body: { code } });
    }
    const text = await t.send(auth, sendBody(), { 'content-type': 'text/plain' });
    expect(text).toMatchObject({ status: 415, body: { code: 'UNSUPPORTED_MEDIA_TYPE' } });
    const other = await t.call('POST', `/api/accounts/${OTHER}/send`, {
      headers: { ...auth, origin: t.origin, 'content-type': 'application/json' },
      body: JSON.stringify(sendBody()),
    });
    expect(other).toMatchObject({ status: 404, body: { code: 'ACCOUNT_NOT_FOUND' } });
    const noSession = await t.send({}, sendBody());
    expect(noSession).toMatchObject({ status: 401 });
    expect(t.supervisor.send).not.toHaveBeenCalled();
    const codes = t.lines.map((l) => (JSON.parse(l) as { code?: string }).code);
    expect(codes).toContain('PAYLOAD_TOO_LARGE');
    expect(t.lines.join('')).not.toContain('xxxxxxxx');
  });
});
