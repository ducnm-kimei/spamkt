// The development server against a fake supervisor on 127.0.0.1:0 (never Zalo): refused outside
// development, an access token to open a session, Host/Origin from config, session/CSRF checks,
// bounded input (chunked too), no-store everywhere, the QR only while the supervisor has one, sends
// deduplicated by idempotency key (a retryable never-sent failure is not kept) and only via
// supervisor.send, stable codes, and logs without message text, QR, token or cookies.
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SendCommand, SendResult } from '@spamkt/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEV_HTTP, DEV_HTTP_ORIGINS } from '../config.js';
import { createGatewayLogger } from '../logger.js';
import type { AccountView } from '../supervisor/supervisor.js';
import {
  DEV_TOKEN_FILE,
  type DevServer,
  DevServerError,
  MAX_BODY_BYTES,
  SEND_KEY_TTL_MS,
  startDevServer,
} from './server.js';

const TENANT = '0199c000-0000-7000-8000-000000000001';
const A = { tenantId: TENANT, channelAccountId: '0199c000-0000-7000-8000-0000000000a1' };
const OTHER = '0199c000-0000-7000-8000-0000000000ff';
const QR_IMAGE = 'iVBORw0KGgoAAAANSUhEUgSECRETQR==';
const TEXT = 'Noi dung tin thu nghiem';
const KEY = '0199c000-0000-7000-8000-00000000e001';
// The published address (config), not the port bound in the test: the checks never use the latter.
const HOST = '127.0.0.1:58080';
const ORIGIN = `http://${HOST}`;
const base = {
  nodeEnv: 'development' as const,
  devHttp: { ...DEV_HTTP, origins: DEV_HTTP_ORIGINS },
  accounts: [{ ...A, kind: 'zalo_personal' as const }],
};

type Reply = { status: number; headers: Record<string, unknown>; body: Record<string, unknown> };
type Options = { headers?: Record<string, string>; body?: string; chunked?: boolean };
let server: DevServer | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await server?.close();
  server = null;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup(view: Partial<AccountView> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dev-http-'));
  dirs.push(dataDir);
  let now = 0;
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
  const config = { ...base, dataDir };
  server = await startDevServer({
    ...{ config, supervisor, log, now: () => now },
    listen: { host: '127.0.0.1', port: 0 },
  });
  const tokenFile = join(dataDir, DEV_TOKEN_FILE);
  const accessToken = (await readFile(tokenFile, 'utf8')).trim();
  const call = (method: string, path: string, o: Options = {}) =>
    new Promise<Reply>((resolve, reject) => {
      const headers = { host: HOST, ...o.headers };
      const port = server!.port;
      const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = '';
        res.on('data', (c: Buffer) => (text += c.toString()));
        res.on('end', () =>
          resolve({ status: res.statusCode!, headers: res.headers, body: JSON.parse(text) }),
        );
      });
      req.on('error', reject);
      if (o.chunked && o.body) {
        for (let i = 0; i < o.body.length; i += 4096) req.write(o.body.slice(i, i + 4096));
        return void req.end();
      }
      req.end(o.body);
    });
  const bearer = { origin: ORIGIN, authorization: `Bearer ${accessToken}` };
  const login = async () => {
    const res = await call('POST', '/api/session', { headers: bearer });
    const cookie = String((res.headers['set-cookie'] as string[])[0]).split(';')[0]!;
    return { cookie, 'x-csrf-token': String(res.body.csrfToken) };
  };
  const send = (auth: Record<string, string>, body: unknown, o: Options = {}) =>
    call('POST', `/api/accounts/${A.channelAccountId}/send`, {
      ...o,
      headers: { ...auth, origin: ORIGIN, 'content-type': 'application/json', ...o.headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return {
    ...{ call, login, send, supervisor, results, lines, bearer, accessToken, tokenFile, config },
    advance: (ms: number) => void (now += ms),
  };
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
const fail = (
  c: SendCommand,
  error: 'unknown' | 'rate_limited' | 'not_connected',
  retry: boolean,
) =>
  ({
    status: 'failed',
    ...A,
    externalMessageId: c.externalMessageId,
    error,
    retryable: retry,
  }) as const;
const flush = () => new Promise((r) => setTimeout(r, 20));

describe('startDevServer', () => {
  it('refuses to start outside development, with ZALO_DEV_HTTP off or no data dir', async () => {
    const log = createGatewayLogger('silent');
    const supervisor = { view: vi.fn(), send: vi.fn() };
    for (const c of [
      { ...base, dataDir: '/tmp', nodeEnv: 'test' as const },
      { ...base, dataDir: '/tmp', nodeEnv: 'production' as const },
      { ...base, dataDir: '/tmp', devHttp: null },
      { ...base, dataDir: null },
    ]) {
      await expect(startDevServer({ config: c, supervisor, log })).rejects.toBeInstanceOf(
        DevServerError,
      );
    }
  });

  it('opens a session only with the access token from the 0600 file, never logged', async () => {
    const t = await setup();
    expect(t.accessToken).toMatch(/^[0-9a-f]{64}$/);
    expect((await stat(t.tokenFile)).mode & 0o777).toBe(0o600);
    // Right Host and Origin headers alone (any client on the Compose network can send them).
    const spoofed = await t.call('POST', '/api/session', { headers: { origin: ORIGIN } });
    expect(spoofed).toMatchObject({ status: 401, body: { code: 'TOKEN_INVALID' } });
    expect(spoofed.headers['set-cookie']).toBeUndefined();
    for (const authorization of [`Bearer ${'0'.repeat(64)}`, t.accessToken, 'Bearer ']) {
      const res = await t.call('POST', '/api/session', {
        headers: { origin: ORIGIN, authorization },
      });
      expect(res).toMatchObject({ status: 401, body: { code: 'TOKEN_INVALID' } });
    }
    expect((await t.call('POST', '/api/session', { headers: t.bearer })).status).toBe(200);
    expect(t.lines.join('')).not.toContain(t.accessToken);

    // A restart writes a new token: the old one no longer opens a session.
    await server!.close();
    const log = createGatewayLogger('silent');
    server = await startDevServer({
      ...{ config: t.config, supervisor: t.supervisor, log },
      listen: { host: '127.0.0.1', port: 0 },
    });
    expect((await readFile(t.tokenFile, 'utf8')).trim()).not.toBe(t.accessToken);
    const stale = await t.call('POST', '/api/session', { headers: t.bearer });
    expect(stale).toMatchObject({ status: 401, body: { code: 'TOKEN_INVALID' } });
  });

  it('checks Host and Origin against ZALO_DEV_HTTP_ORIGIN, not the bound port', async () => {
    const t = await setup();
    const bound = `127.0.0.1:${server!.port}`;
    for (const host of [
      'evil.example',
      'evil.example:58080',
      'localhost:1',
      bound,
      '[::1]:58080',
    ]) {
      const res = await t.call('POST', '/api/session', { headers: { ...t.bearer, host } });
      expect(res).toMatchObject({ status: 403, body: { code: 'HOST_REJECTED' } });
    }
    const localhost = { ...t.bearer, host: 'localhost:58080', origin: 'http://localhost:58080' };
    expect((await t.call('POST', '/api/session', { headers: localhost })).status).toBe(200);
    const origins: Record<string, string>[] = [
      { authorization: t.bearer.authorization },
      { ...t.bearer, origin: 'http://evil.example' },
      { ...t.bearer, origin: 'null' },
      { ...t.bearer, origin: `http://${bound}` },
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
    const res = await t.call('POST', '/api/session', { headers: t.bearer });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(String((res.headers['set-cookie'] as string[])[0])).toMatch(
      /^zalo_dev_sid=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/api; Max-Age=43200$/,
    );
    const auth = await t.login();
    const cases = [
      [{}, 401, 'SESSION_REQUIRED'],
      [{ cookie: 'zalo_dev_sid=forged' }, 401, 'SESSION_REQUIRED'],
      [{ cookie: auth.cookie.replace(/=.*/, (v) => v.toUpperCase()) }, 401, 'SESSION_REQUIRED'],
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
    expect(t.lines.join('')).not.toContain(auth.cookie.split('=')[1]!);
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
    let auth = await t.login();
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
    t.advance(SEND_KEY_TTL_MS - 1);
    auth = await t.login(); // sessions last 12 h
    expect((await t.send(auth, sendBody())).body).toEqual({ status: 'sent' }); // answered: same
    const conflict = await t.send(auth, sendBody({ text: 'another' }));
    expect(conflict).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(t.supervisor.send).toHaveBeenCalledTimes(1);

    // Past 24 h the same command goes to the supervisor again, under the same externalMessageId
    // (= its IPC requestId): the child answers it from AnsweredRequests, never a second call.
    t.advance(1);
    auth = await t.login();
    const late = t.send(auth, sendBody());
    await flush();
    expect(t.supervisor.send).toHaveBeenCalledTimes(2);
    expect(t.supervisor.send.mock.calls[1]![0]).toEqual(command);
    t.results[1]!(sentResult(command));
    expect((await late).body).toEqual({ status: 'sent' });
    expect(t.lines.join('')).not.toContain(TEXT);
  });

  it('keeps unknown and final failures; forgets a retryable never-sent one', async () => {
    const t = await setup();
    const auth = await t.login();
    const [key2, key3] = [
      '0199c000-0000-7000-8000-00000000e002',
      '0199c000-0000-7000-8000-00000000e003',
    ];
    const unknown = t.send(auth, sendBody());
    const limited = t.send(auth, sendBody({ idempotencyKey: key2 }));
    const offline = t.send(auth, sendBody({ idempotencyKey: key3 }));
    await flush();
    const [c1, c2, c3] = t.supervisor.send.mock.calls.map(([c]) => c);
    t.results[0]!(fail(c1!, 'unknown', false));
    t.results[1]!(fail(c2!, 'rate_limited', true));
    t.results[2]!(fail(c3!, 'not_connected', true));
    expect((await unknown).body).toEqual({ status: 'unknown' });
    expect((await limited).body).toEqual({
      status: 'failed',
      error: 'rate_limited',
      retryable: true,
    });
    expect((await offline).body).toMatchObject({ error: 'not_connected' });
    expect((await t.send(auth, sendBody())).body).toEqual({ status: 'unknown' }); // never resent
    expect(t.supervisor.send).toHaveBeenCalledTimes(3);

    // Retried after reconnecting: the same key sends (nothing was sent before).
    const retried = t.send(auth, sendBody({ idempotencyKey: key3 }));
    await flush();
    expect(t.supervisor.send).toHaveBeenCalledTimes(4);
    t.results[3]!(sentResult(c3!));
    expect((await retried).body).toEqual({ status: 'sent' });
  });

  it('refuses invalid, oversized (chunked too) or non-JSON input before any send', async () => {
    const t = await setup();
    const auth = await t.login();
    const huge = JSON.stringify(sendBody({ text: 'x'.repeat(MAX_BODY_BYTES) }));
    const bad = [
      [sendBody({ text: '   ' }), 400, 'INVALID_REQUEST'],
      [sendBody({ text: 'x'.repeat(4001) }), 400, 'INVALID_REQUEST'],
      [sendBody({ idempotencyKey: 'abc' }), 400, 'INVALID_REQUEST'],
      [sendBody({ extra: 1 }), 400, 'INVALID_REQUEST'],
      [sendBody({ threadType: 'page' }), 400, 'INVALID_REQUEST'],
      ['{not json', 400, 'INVALID_JSON'],
      [huge, 413, 'PAYLOAD_TOO_LARGE'],
    ] as const;
    for (const [body, status, code] of bad) {
      expect(await t.send(auth, body)).toMatchObject({ status, body: { code } });
    }
    const chunked = await t.send(auth, huge, { chunked: true }); // no Content-Length
    expect(chunked).toMatchObject({ status: 413, body: { code: 'PAYLOAD_TOO_LARGE' } });
    const text = await t.send(auth, sendBody(), { headers: { 'content-type': 'text/plain' } });
    expect(text).toMatchObject({ status: 415, body: { code: 'UNSUPPORTED_MEDIA_TYPE' } });
    const other = await t.call('POST', `/api/accounts/${OTHER}/send`, {
      headers: { ...auth, origin: ORIGIN, 'content-type': 'application/json' },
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
