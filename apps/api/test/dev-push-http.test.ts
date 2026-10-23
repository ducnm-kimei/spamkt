// Development push check endpoints over HTTP (S0-11c), on a real Nest server bound to an ephemeral
// loopback port. web-push is mocked: no test contacts Apple, FCM, Mozilla or any other service.
// These diagnostics are development-only and unauthenticated (S0 has no auth): the permission cases
// of definition-of-done §5 (in scope / 403 / 404 / other tenant) are deferred to S1, when real push
// (S3) gets authenticated, permission-filtered routes. Here: scoped registration and send, handles
// bound to the tenant of their Host, request validation, same-origin and JSON checks on a resolved
// tenant host, unknown/expired handles, and absence outside development and in single_tenant.
import { createECDH, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { createLogger } from '@spamkt/logger';
import {
  DEV_PUSH_ERROR_CODES as CODES,
  devPushSubscribeResponseSchema,
  type DevPushSubscription,
  devPushTestResponseSchema,
  PROBLEM_CONTENT_TYPE,
  problemSchema,
} from '@spamkt/shared';
import { createApp } from '../src/app.module.js';
import {
  type ApiConfig,
  type ApiPushConfig,
  loadApiConfig,
  type NodeEnv,
} from '../src/platform/config/config.module.js';
import { AppException } from '../src/platform/errors/problem.filter.js';
import { normalizeHost } from '../src/platform/tenant/host.js';
import { DevPushModule } from '../src/modules/push/dev-push.module.js';
import {
  DEV_PUSH_REGISTRATION_TTL_MS,
  DevPushService,
  PUSH_TTL_S,
} from '../src/modules/push/dev-push.service.js';

vi.mock('web-push', () => ({ default: { sendNotification: vi.fn() } }));
const send = vi.mocked(webpush.sendNotification);

const point = () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return ecdh.getPublicKey().toString('base64url');
};
const PRIVATE_KEY = 'synthetic-private-key-material';
const privateKey = vi.fn(() => PRIVATE_KEY);
const PUSH: ApiPushConfig = Object.freeze({
  publicKey: point(),
  subject: 'mailto:dev@spamkt.vn',
  privateKey,
});
const POINTS = [point(), point()];
const sub = (n: number): DevPushSubscription => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
  expirationTime: null,
  keys: { p256dh: POINTS[n]!, auth: 'A'.repeat(22) },
});
const TENANT = randomUUID();
const OTHER_TENANT = randomUUID();
const TENANTS = new Map([
  ['acme.spa.localhost', TENANT],
  ['other.spa.localhost', OTHER_TENANT],
]);
/** Host name → tenant like the directory; it reads headers.host (the first Host only) on purpose,
 * so the guard's own one-Host check is what refuses a repeated Host here. */
const tenantResolver = {
  resolve: async (req: IncomingMessage) => {
    const host = req.headers.host ?? '';
    const id = TENANTS.get(normalizeHost(host, [host]) ?? '');
    if (id === undefined) throw new AppException(404, 'TENANT_NOT_FOUND');
    return id;
  },
};
let port = 0;
/** The Host (and same-origin Origin host) of a tenant name on the test server. */
const at = (name: string) => `${name}:${port}`;

/** A pino destination collecting the JSON log lines. */
const lines: string[] = [];
const destination = { write: (line: string) => void lines.push(line) };

let app: NestExpressApplication | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  send.mockReset();
  privateKey.mockClear();
  lines.length = 0;
  vi.restoreAllMocks();
});

const configOf = (nodeEnv: NodeEnv, push: ApiPushConfig | undefined): ApiConfig => ({
  ...loadApiConfig({ NODE_ENV: nodeEnv === 'production' ? 'test' : nodeEnv, DB_PASSWORD: 'x' }),
  nodeEnv,
  ...(push === undefined ? {} : { push }),
});

async function start(nodeEnv: NodeEnv = 'development', push: ApiPushConfig | null = PUSH) {
  app = await createApp(
    configOf(nodeEnv, push ?? undefined),
    createLogger('info', destination),
    [],
    {
      tenantResolver,
    },
  );
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
  return at('acme.spa.localhost');
}
const healthz = () => fetch(`http://127.0.0.1:${port}/healthz`);

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

/** A raw POST to the loopback server with Host `host`: node:http lets the test choose Host,
 * Origin, Sec-Fetch-Site and Content-Type freely. */
function post(
  host: string,
  path: string,
  body: unknown,
  headers: Record<string, string | undefined> = {},
): Promise<Reply> {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const all: Record<string, string> = {
    host,
    'content-type': 'application/json',
    origin: `http://${host}`,
    'sec-fetch-site': 'same-origin',
  };
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) delete all[name];
    else all[name] = value;
  }
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path, method: 'POST', headers: all };
    const req = httpRequest(options, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (data += chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: data }),
      );
    });
    req.on('error', reject);
    req.end(text);
  });
}

const subscribe = (host: string, n: number) =>
  post(host, '/dev/push/subscribe', { subscription: sub(n) });
const handleOf = (reply: Reply) =>
  devPushSubscribeResponseSchema.parse(JSON.parse(reply.text)).handle;

/** The problem body of `reply`, checked against the shared contract and the no-store rule. */
function problemOf(reply: Reply, status: number) {
  expect(reply.status).toBe(status);
  expect(String(reply.headers['content-type']).split(';')[0]).toBe(PROBLEM_CONTENT_TYPE);
  expect(reply.headers['cache-control']).toBe('no-store');
  return problemSchema.parse(JSON.parse(reply.text));
}

/** Nothing secret or identifying reached the response or a log line. */
function expectNoLeak(...texts: string[]) {
  for (const text of [...texts, ...lines]) {
    for (const value of [PRIVATE_KEY, sub(0).endpoint, sub(1).endpoint, POINTS[0]!, POINTS[1]!]) {
      expect(text).not.toContain(value);
    }
  }
}

describe('development: registration and send', () => {
  it('registers, then sends the fixed notification to the one registration the handle selects', async () => {
    const host = await start();
    const first = await subscribe(host, 0);
    const second = await subscribe(host, 1);
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    const body = devPushSubscribeResponseSchema.parse(JSON.parse(first.text));
    expect(body.vapidPublicKey).toBe(PUSH.publicKey);
    expect(handleOf(second)).not.toBe(body.handle);

    send.mockResolvedValueOnce({ statusCode: 201, body: '', headers: {} });
    const sent = await post(host, '/dev/push/test', { handle: handleOf(second) });
    expect(sent.status).toBe(200);
    expect(sent.headers['cache-control']).toBe('no-store');
    expect(devPushTestResponseSchema.parse(JSON.parse(sent.text))).toEqual({ status: 'accepted' });
    expect(send).toHaveBeenCalledTimes(1);
    const [target, payload, options] = send.mock.calls[0]!;
    expect(target).toEqual({ endpoint: sub(1).endpoint, keys: sub(1).keys });
    expect(JSON.parse(payload as string)).toMatchObject({ kind: 'diagnostic', v: 1 });
    expect(options).toMatchObject({
      TTL: PUSH_TTL_S,
      vapidDetails: { subject: PUSH.subject, publicKey: PUSH.publicKey, privateKey: PRIVATE_KEY },
    });
    expectNoLeak(first.text, second.text, sent.text);
  });

  it('answers a second test of the same endpoint with 429 and Retry-After', async () => {
    const host = await start();
    const handle = handleOf(await subscribe(host, 0));
    send.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    expect((await post(host, '/dev/push/test', { handle })).status).toBe(200);
    const again = await post(host, '/dev/push/test', { handle });
    expect(problemOf(again, 429).code).toBe(CODES.TEST_COOLDOWN);
    expect(Number(again.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps the registration on a provider failure and sanitizes the answer', async () => {
    const host = await start();
    const handle = handleOf(await subscribe(host, 0));
    send.mockRejectedValueOnce(
      Object.assign(new Error(`provider said no to ${sub(0).endpoint}`), {
        statusCode: 500,
        body: 'provider body',
      }),
    );
    const failed = await post(host, '/dev/push/test', { handle });
    const problem = problemOf(failed, 502);
    expect(problem.code).toBe(CODES.DELIVERY_FAILED);
    expect(failed.text).not.toContain('provider');
    expectNoLeak(failed.text);
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 60_000); // past the cooldown
    send.mockResolvedValueOnce({ statusCode: 201, body: '', headers: {} });
    expect((await post(host, '/dev/push/test', { handle })).status).toBe(200);
  });
});

describe('development: unknown and expired handles', () => {
  it("answers a handle used from another tenant's host like an unknown one", async () => {
    const host = await start();
    const handle = handleOf(await subscribe(host, 0));
    const other = at('other.spa.localhost');
    const reply = await post(other, '/dev/push/test', { handle });
    expect(problemOf(reply, 404)).toMatchObject({ code: CODES.REGISTRATION_NOT_FOUND });
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce({ statusCode: 201, body: '', headers: {} });
    expect((await post(host, '/dev/push/test', { handle })).status).toBe(200); // still its own
  });

  it('rejects a well-formed handle nobody registered', async () => {
    const host = await start();
    const reply = await post(host, '/dev/push/test', { handle: 'A'.repeat(43) });
    expect(problemOf(reply, 404).code).toBe(CODES.REGISTRATION_NOT_FOUND);
    expect(send).not.toHaveBeenCalled();
  });

  it('forgets a handle whose subscription the push service reports gone (410, then 404)', async () => {
    const host = await start();
    const handle = handleOf(await subscribe(host, 0));
    send.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 410 }));
    expect(problemOf(await post(host, '/dev/push/test', { handle }), 410).code).toBe(
      CODES.SUBSCRIPTION_EXPIRED,
    );
    const after = await post(host, '/dev/push/test', { handle });
    expect(problemOf(after, 404).code).toBe(CODES.REGISTRATION_NOT_FOUND);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rejects a handle past its lifetime', async () => {
    const host = await start();
    const handle = handleOf(await subscribe(host, 0));
    const later = Date.now() + DEV_PUSH_REGISTRATION_TTL_MS + 1;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    expect(problemOf(await post(host, '/dev/push/test', { handle }), 404).code).toBe(
      CODES.REGISTRATION_NOT_FOUND,
    );
    expect(send).not.toHaveBeenCalled();
  });
});

describe('development: invalid requests', () => {
  it.each([
    ['malformed JSON', '/dev/push/subscribe', '{"subscription":', 'BAD_REQUEST'],
    [
      'an endpoint outside the push services',
      '/dev/push/subscribe',
      { subscription: { ...sub(0), endpoint: 'https://attacker.example.net/push' } },
      CODES.INVALID_SUBSCRIPTION,
    ],
    [
      'an unknown field',
      '/dev/push/subscribe',
      { subscription: sub(0), userId: TENANT },
      CODES.INVALID_SUBSCRIPTION,
    ],
    ['no subscription', '/dev/push/subscribe', {}, CODES.INVALID_SUBSCRIPTION],
    ['a malformed handle', '/dev/push/test', { handle: 'short' }, 'BAD_REQUEST'],
    [
      'a recipient next to the handle',
      '/dev/push/test',
      { handle: 'A'.repeat(43), userId: TENANT },
      'BAD_REQUEST',
    ],
    ['a message text', '/dev/push/test', { handle: 'A'.repeat(43), text: 'hi' }, 'BAD_REQUEST'],
    ['a JSON array', '/dev/push/test', [], 'BAD_REQUEST'],
  ] as const)('rejects %s with 400', async (_name, path, body, code) => {
    const host = await start();
    const reply = await post(host, path, body);
    expect(problemOf(reply, 400).code).toBe(code);
    expect(send).not.toHaveBeenCalled();
    expect(reply.text).not.toContain('attacker');
  });

  it.each([
    ['/dev/push/subscribe', CODES.INVALID_SUBSCRIPTION],
    ['/dev/push/test', 'BAD_REQUEST'],
  ] as const)('answers an empty JSON body on %s with 400, not 415', async (path, code) => {
    const host = await start();
    expect(problemOf(await post(host, path, ''), 400).code).toBe(code);
  });

  it.each(['text/plain', 'application/x-www-form-urlencoded', undefined])(
    'requires application/json (content type %s: 415)',
    async (type) => {
      const host = await start();
      const reply = await post(
        host,
        '/dev/push/subscribe',
        { subscription: sub(0) },
        {
          'content-type': type,
        },
      );
      expect(problemOf(reply, 415).code).toBe('UNSUPPORTED_MEDIA_TYPE');
    },
  );
});

// The guard runs after Express' JSON parser: a malformed body is a 400 whatever its origin, and
// neither reaches the handler.
describe('development: cross-origin requests', () => {
  it.each([
    ['another origin', { origin: 'http://evil.spa.localhost' }],
    ["another tenant's host", { origin: 'http://other.spa.localhost' }],
    ['another port', { origin: 'http://127.0.0.1:1' }],
    ['no Origin', { origin: undefined }],
    ['Origin null', { origin: 'null' }],
    ['a non-http Origin', { origin: 'file:///tmp/x' }],
    ['Sec-Fetch-Site cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['Sec-Fetch-Site same-site', { 'sec-fetch-site': 'same-site' }],
  ] as const)('rejects %s with 403 before the handler runs', async (_name, headers) => {
    const host = await start();
    const handle = handleOf(await subscribe(host, 0));
    for (const [path, body] of [
      ['/dev/push/subscribe', { subscription: sub(1) }],
      ['/dev/push/test', { handle }],
    ] as const) {
      const reply = await post(host, path, body, headers);
      expect(problemOf(reply, 403).code).toBe('FORBIDDEN');
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a Host naming no tenant before any check, even with a matching Origin', async () => {
    await start();
    const host = at('attacker.example.net'); // DNS rebinding to the dev box, a direct port
    const reply = await post(host, '/dev/push/subscribe', { subscription: sub(0) });
    expect(problemOf(reply, 404).code).toBe('TENANT_NOT_FOUND');
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a repeated Host or Origin with 403', async () => {
    const host = await start();
    const body = JSON.stringify({ subscription: sub(0) });
    for (const extra of [`Host: ${at('other.spa.localhost')}`, 'Origin: http://evil.example']) {
      const socket = connect(port, '127.0.0.1');
      await once(socket, 'connect');
      socket.end(
        [
          'POST /dev/push/subscribe HTTP/1.1',
          `Host: ${host}`,
          `Origin: http://${host}`,
          extra,
          'Content-Type: application/json',
          `Content-Length: ${Buffer.byteLength(body)}`,
          'Connection: close',
          '',
          body,
        ].join('\r\n'),
      );
      let text = '';
      for await (const chunk of socket) text += String(chunk);
      expect(text.split('\r\n', 1)[0]).toBe('HTTP/1.1 403 Forbidden');
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects an Origin whose scheme is not the one the request used', async () => {
    const host = await start();
    for (const site of ['same-origin', undefined]) {
      const reply = await post(
        host,
        '/dev/push/subscribe',
        { subscription: sub(0) },
        {
          origin: `https://${host}`,
          'sec-fetch-site': site,
        },
      );
      expect(problemOf(reply, 403).code).toBe('FORBIDDEN');
    }
  });

  it('compares host names as tenant resolution does (case, trailing dot)', async () => {
    await start();
    for (const [host, origin] of [
      [at('ACME.spa.localhost.'), `http://${at('acme.spa.localhost')}`],
      [at('acme.spa.localhost'), `http://${at('Acme.Spa.Localhost.')}`],
    ]) {
      const reply = await post(host!, '/dev/push/subscribe', { subscription: sub(0) }, { origin });
      expect(reply.status).toBe(200);
    }
  });

  it('accepts a same-origin request without Sec-Fetch-Site (older browsers)', async () => {
    const host = await start();
    const reply = await post(
      host,
      '/dev/push/subscribe',
      { subscription: sub(0) },
      {
        'sec-fetch-site': undefined,
      },
    );
    expect(reply.status).toBe(200);
  });
});

describe('development: caching', () => {
  it('answers no-store on success, guard refusals and service problems alike', async () => {
    const host = await start();
    const replies = [
      await subscribe(host, 0),
      await post(host, '/dev/push/test', { handle: 'A'.repeat(43) }), // service 404
      await post(host, '/dev/push/test', { handle: 'x' }), // schema 400
      await post(host, '/dev/push/test', {}, { origin: 'http://evil.example' }), // guard 403
      await post(host, '/dev/push/test', {}, { 'content-type': 'text/plain' }), // guard 415
    ];
    expect(replies.map((r) => r.status)).toEqual([200, 404, 400, 403, 415]);
    for (const reply of replies) expect(reply.headers['cache-control']).toBe('no-store');
  });
});

describe('development without VAPID', () => {
  it('boots with the probes intact and answers 503 PUSH_NOT_CONFIGURED', async () => {
    const host = await start('development', null);
    const probe = await healthz();
    expect(probe.status).toBe(200);
    const reply = await subscribe(host, 0);
    expect(problemOf(reply, 503).code).toBe(CODES.NOT_CONFIGURED);
    const test = await post(host, '/dev/push/test', { handle: 'A'.repeat(43) });
    expect(problemOf(test, 503).code).toBe(CODES.NOT_CONFIGURED);
  });
});

describe('outside development', () => {
  it.each(['test', 'production'] as const)(
    '%s: no route, no sender, no VAPID access, probes intact',
    async (nodeEnv) => {
      const host = await start(nodeEnv, PUSH); // even if a push config were somehow present
      for (const path of ['/dev/push/subscribe', '/dev/push/test']) {
        const reply = await post(host, path, { subscription: sub(0), handle: 'A'.repeat(43) });
        expect(problemOf(reply, 404).code).toBe('NOT_FOUND');
      }
      expect(() => app?.get(DevPushService, { strict: false })).toThrow();
      expect(privateKey).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect((await healthz()).status).toBe(200);
    },
  );

  it.each(['test', 'production'] as const)('%s: register() adds nothing', (nodeEnv) => {
    const tenancy = { mode: 'multi_tenant' } as const;
    expect(DevPushModule.register({ nodeEnv, push: PUSH, tenancy })).toEqual({
      module: DevPushModule,
    });
  });

  it('development in single_tenant (Host never read): register() adds nothing', () => {
    const tenancy = { mode: 'single_tenant', tenantId: TENANT } as const;
    expect(DevPushModule.register({ nodeEnv: 'development', push: PUSH, tenancy })).toEqual({
      module: DevPushModule,
    });
  });

  it('refuses to build the sender outside development (defense in the service)', () => {
    for (const nodeEnv of ['test', 'production'] as const) {
      expect(() => new DevPushService({ nodeEnv, push: PUSH })).toThrow(/development-only/);
    }
    expect(privateKey).not.toHaveBeenCalled();
  });
});
