// S3-15e2; US-PUSH-05, -07; brainstorm §3.9; invariants 1, 7, 10:
// real HTTP, Compose Postgres/Redis, fresh tenants, counts only, no external push service.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { PUSH_ERROR_CODES } from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, openDatabase } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';
import { codeOf, config, signedIn, type Server } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

vi.mock('web-push', () => ({ default: { sendNotification: vi.fn() } }));
const hosts = new Map<string, string>();
let server: Server;
let redis: Redis;
async function boot(port?: number): Promise<Server> {
  const app = await createApp(
    port === undefined
      ? config
      : { ...config, redis: { ...config.redis, host: '127.0.0.1', port } },
    createLogger('silent'),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts.get((req.headers.host ?? '').split(':')[0]!)!,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  return { app, port: (app.getHttpServer().address() as AddressInfo).port };
}
async function fixture() {
  const tenantId = await createTestTenant('Push opened');
  const host = `${randomUUID()}.spa.localhost`;
  hosts.set(host, tenantId);
  return { tenantId, host, staff: await signedIn(tenantId, 'Staff without role grants') };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const keyOf = (f: Fixture) =>
  `spamkt:push:metric:${f.tenantId}:${new Date().toISOString().slice(0, 10)}`;
const call = (
  f: Fixture,
  body: unknown = { kind: 'message' },
  token = f.staff.token,
  target = server,
) =>
  send(target.port, 'POST', `${f.host}:${target.port}`, '/push/opened', {
    body: JSON.stringify(body),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });

beforeAll(async () => {
  server = await boot();
  redis = new Redis(redisOptions(config.redis));
});
afterAll(async () => {
  redis?.disconnect();
  await server?.app.close();
  await closeDatabase();
});

describe('POST /api/push/opened', () => {
  it('accepts staff without grants, returns empty 204 no-store and increments only opened', async () => {
    const f = await fixture();
    const key = keyOf(f);
    await redis.hset(key, 'sent', '3', 'opened', '2');
    const reply = await call(f);
    expect([reply.status, reply.text, reply.headers['cache-control']]).toEqual([
      204,
      '',
      'no-store',
    ]);
    expect(await redis.hgetall(key)).toEqual({ sent: '3', opened: '3' });
    expect(await redis.ttl(key)).toBeGreaterThan(39 * 86_400);
  });
  it('401 without a token and no count', async () => {
    const f = await fixture();
    const reply = await send(server.port, 'POST', `${f.host}:${server.port}`, '/push/opened', {
      body: JSON.stringify({ kind: 'message' }),
    });
    expect(codeOf(reply)).toBe('401 AUTH_UNAUTHENTICATED');
    expect(await redis.exists(keyOf(f))).toBe(0);
  });
  it.each([
    {},
    { kind: 'diagnostic' },
    { kind: 'message', extra: true },
    { kind: 'message', tenantId: randomUUID() },
  ])('400 with no count for invalid body %j', async (body) => {
    const f = await fixture();
    expect(codeOf(await call(f, body))).toBe('400 BAD_REQUEST');
    expect(await redis.exists(keyOf(f))).toBe(0);
  });
  it('counts in the caller tenant only and rejects a token on another tenant host', async () => {
    const a = await fixture();
    const b = await fixture();
    await redis.hset(keyOf(a), 'opened', '7');
    expect((await call(b)).status).toBe(204);
    expect(await redis.hget(keyOf(b), 'opened')).toBe('1');
    expect(await redis.hget(keyOf(a), 'opened')).toBe('7');
    expect(codeOf(await call(b, { kind: 'message' }, a.staff.token))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect(await redis.hget(keyOf(b), 'opened')).toBe('1');
  });
  it('503 PUSH_METRIC_UNAVAILABLE with no-store when the metric Redis is unreachable', async () => {
    const f = await fixture();
    const proxy = await startRedisFaultProxy();
    const faulty = await boot(proxy.port);
    try {
      await proxy.close();
      const reply = await call(f, { kind: 'message' }, f.staff.token, faulty);
      expect(codeOf(reply)).toBe(`503 ${PUSH_ERROR_CODES.METRIC_UNAVAILABLE}`);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(await redis.exists(keyOf(f))).toBe(0);
    } finally {
      await faulty.app.close();
      openDatabase();
    }
  });
});
