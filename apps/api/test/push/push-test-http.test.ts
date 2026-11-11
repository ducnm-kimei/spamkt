// S3-14b (US-PUSH-09): POST /api/push/test sends the diagnostic notification to the caller's OWN
// current device only, with a 30 s per-device cooldown in Redis written after the device was found.
// Real server over the Compose Postgres/Redis; web-push is mocked, so no test contacts any push
// service; synthetic VAPID keys. Logs (debug) and reply bodies never hold an endpoint or key.
import 'reflect-metadata';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { sql } from 'drizzle-orm';
import webpush from 'web-push';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import {
  PUSH_ERROR_CODES,
  problemSchema,
  pushDeviceSchema,
  pushTestResponseSchema,
} from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import type { ApiConfig, ApiPushConfig } from '../../src/platform/config/config.module.js';
import { PUSH_TTL_S } from '../../src/modules/push/dev-push.service.js';
import { closeDatabase, openDatabase, withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';
import { config, openSession, signedIn, type SignedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

vi.mock('web-push', () => ({ default: { sendNotification: vi.fn() } }));
const transport = vi.mocked(webpush.sendNotification);
const ACCEPTED = { statusCode: 201, body: '', headers: {} };

const point = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return e.getPublicKey().toString('base64url');
};
const PRIVATE_KEY = 'synthetic-vapid-private-key-material';
const SERVICE_BODY = 'synthetic-push-service-error-body';
const push: ApiPushConfig = {
  publicKey: point(),
  subject: 'mailto:synthetic@spamkt.vn',
  privateKey: () => PRIVATE_KEY,
};
const secrets: string[] = [PRIVATE_KEY, SERVICE_BODY];
const lines: string[] = [];
const replies: string[] = [];
const hosts = new Map<string, string>();

interface Booted {
  readonly app: NestExpressApplication;
  readonly port: number;
}
async function boot(cfg: ApiConfig): Promise<Booted> {
  const app = await createApp(
    cfg,
    createLogger('debug', { write: (line) => void lines.push(line) }),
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
let main: Booted;

const subscription = () => {
  const path = randomUUID();
  const value = {
    endpoint: `https://fcm.googleapis.com/fcm/send/${path}`,
    keys: { p256dh: point(), auth: randomBytes(16).toString('base64url') },
  };
  secrets.push(path, value.endpoint, value.keys.p256dh, value.keys.auth);
  return value;
};
async function call(
  server: Booted,
  host: string,
  who: SignedIn | undefined,
  path: string,
  body: unknown,
): Promise<Reply> {
  const reply = await send(server.port, 'POST', `${host}:${server.port}`, path, {
    body: JSON.stringify(body),
    lines: who === undefined ? [] : [['authorization', `Bearer ${who.token}`]],
  });
  replies.push(reply.text);
  return reply;
}
const tryPush = (who: SignedIn | undefined, host: string, subscriptionId: unknown, server = main) =>
  call(server, host, who, '/push/test', { subscriptionId });
const codeOf = (reply: Reply) =>
  `${reply.status} ${reply.status >= 400 ? problemSchema.parse(JSON.parse(reply.text)).code : ''}`.trim();
const bodyOf = (reply: Reply) => {
  const body = JSON.parse(reply.text) as Record<string, unknown>;
  delete body.requestId;
  return body;
};

interface Device {
  readonly id: string;
  readonly sub: ReturnType<typeof subscription>;
}
async function device(host: string, who: SignedIn): Promise<Device> {
  const sub = subscription();
  const reply = await call(main, host, who, '/push/subscriptions', { subscription: sub });
  expect(reply.status).toBe(200);
  return { id: pushDeviceSchema.parse(JSON.parse(reply.text)).id, sub };
}
/** A fresh tenant: A with sessions A1, A2, B with B1; one device per session. */
async function fixture() {
  const tenantId = await createTestTenant('Push test HTTP');
  const host = `${randomUUID()}.spa.localhost`;
  hosts.set(host, tenantId);
  const a1 = await signedIn(tenantId, 'A');
  const a2 = await openSession(tenantId, a1.userId);
  const b1 = await signedIn(tenantId, 'B');
  return {
    tenantId,
    host,
    a1,
    a2,
    b1,
    d1: await device(host, a1),
    d2: await device(host, a2),
    db: await device(host, b1),
  };
}
const row = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => {
    const r = await tx.execute<{ last_success_at: Date | null; failure_count: number }>(
      sql`SELECT last_success_at, failure_count FROM push_subscriptions WHERE id = ${id}`,
    );
    return r.rows[0];
  });
const auditActions = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) =>
    (
      await tx.execute<{ action: string }>(sql`SELECT after ->> 'action' AS action FROM audit_logs
        WHERE action = 'push.subscription_changed' AND object_id = ${id} ORDER BY created_at, id`)
    ).rows.map((r) => r.action),
  );
const serviceError = (statusCode?: number) =>
  Object.assign(new Error(`push service said ${SERVICE_BODY}`), {
    ...(statusCode === undefined ? { code: 'ETIMEDOUT' } : { statusCode }),
    body: SERVICE_BODY,
    endpoint: 'see secrets',
  });

beforeAll(async () => {
  main = await boot({ ...config, push });
});
afterEach(() => {
  transport.mockReset();
  for (const text of [...lines, ...replies])
    for (const secret of secrets) expect(text).not.toContain(secret);
});
afterAll(async () => {
  await main?.app.close();
  await closeDatabase();
});

describe('POST /api/push/test', () => {
  it('sends once to the caller current device with the decrypted keys, TTL 300 and a diagnostic', async () => {
    const f = await fixture();
    transport.mockResolvedValue(ACCEPTED);
    const reply = await tryPush(f.a1, f.host, f.d1.id);
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(pushTestResponseSchema.parse(JSON.parse(reply.text))).toEqual({ status: 'accepted' });
    expect(transport).toHaveBeenCalledTimes(1);
    const [target, payload, options] = transport.mock.calls[0]!;
    expect(target).toEqual({ endpoint: f.d1.sub.endpoint, keys: f.d1.sub.keys });
    expect(JSON.parse(payload as string)).toMatchObject({ v: 1, kind: 'diagnostic' });
    expect(options).toMatchObject({
      TTL: PUSH_TTL_S,
      timeout: 10_000,
      vapidDetails: { subject: push.subject, publicKey: push.publicKey, privateKey: PRIVATE_KEY },
    });
    expect(PUSH_TTL_S).toBe(300);
    expect((await row(f.tenantId, f.d1.id))?.last_success_at).not.toBeNull();
  });

  it('401 without a token; 400 for a malformed body or an identity field', async () => {
    const f = await fixture();
    expect(codeOf(await tryPush(undefined, f.host, f.d1.id))).toBe('401 AUTH_UNAUTHENTICATED');
    expect((await tryPush(f.a1, f.host, 'not-a-uuid')).status).toBe(400);
    expect(
      (
        await call(main, f.host, f.a1, '/push/test', {
          subscriptionId: f.d1.id,
          userId: f.b1.userId,
        })
      ).status,
    ).toBe(400);
    expect(transport).not.toHaveBeenCalled();
  });

  it('identical 404 for another session, another user and another tenant; 404 writes no cooldown', async () => {
    const f = await fixture();
    const other = await fixture();
    transport.mockResolvedValue(ACCEPTED);
    const misses = [
      await tryPush(f.a1, f.host, f.d2.id), // A's other session
      await tryPush(f.a1, f.host, f.db.id), // B
      await tryPush(f.a1, f.host, other.d1.id), // another tenant
      await tryPush(f.a1, f.host, randomUUID()),
    ];
    for (const miss of misses) expect(codeOf(miss)).toBe('404 NOT_FOUND');
    for (const miss of misses) expect(bodyOf(miss)).toEqual(bodyOf(misses[0]!));
    expect(transport).not.toHaveBeenCalled();
    // The devices that were targeted are untouched and not cooling down for their owners.
    expect((await tryPush(f.a2, f.host, f.d2.id)).status).toBe(200);
    expect((await tryPush(f.b1, f.host, f.db.id)).status).toBe(200);
    expect((await tryPush(other.a1, other.host, other.d1.id)).status).toBe(200);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('429 PUSH_TEST_COOLDOWN with Retry-After 1-30 on a second test; devices cool down independently', async () => {
    const f = await fixture();
    transport.mockResolvedValue(ACCEPTED);
    expect((await tryPush(f.a1, f.host, f.d1.id)).status).toBe(200);
    const again = await tryPush(f.a1, f.host, f.d1.id);
    expect(codeOf(again)).toBe(`429 ${PUSH_ERROR_CODES.TEST_COOLDOWN}`);
    const retry = Number(again.headers['retry-after']);
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(30);
    expect(transport).toHaveBeenCalledTimes(1);
    expect((await tryPush(f.a2, f.host, f.d2.id)).status).toBe(200);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('503 PUSH_NOT_CONFIGURED without push config: no send, no cooldown', async () => {
    const f = await fixture();
    expect(config.push).toBeUndefined();
    const bare = await boot(config); // test config: no push (it is development-only)
    try {
      expect(codeOf(await tryPush(f.a1, f.host, f.d1.id, bare))).toBe(
        `503 ${PUSH_ERROR_CODES.NOT_CONFIGURED}`,
      );
    } finally {
      await bare.app.close();
      openDatabase(); // closing an app ends the process-wide pools; the main app still needs them
    }
    expect(transport).not.toHaveBeenCalled();
    transport.mockResolvedValue(ACCEPTED);
    expect((await tryPush(f.a1, f.host, f.d1.id)).status).toBe(200);
  });

  it.each([404, 410])(
    'a %i from the service: 410, the row deleted, audited expired',
    async (status) => {
      const f = await fixture();
      transport.mockRejectedValue(serviceError(status));
      expect(codeOf(await tryPush(f.a1, f.host, f.d1.id))).toBe(
        `410 ${PUSH_ERROR_CODES.SUBSCRIPTION_EXPIRED}`,
      );
      expect(await row(f.tenantId, f.d1.id)).toBeUndefined();
      expect(await auditActions(f.tenantId, f.d1.id)).toEqual(['registered', 'expired']);
      expect(await row(f.tenantId, f.d2.id)).toBeDefined();
    },
  );

  it.each([401, 403])(
    'a %i from the service: 502 PUSH_AUTH_REJECTED, the row kept with one failure',
    async (status) => {
      const f = await fixture();
      transport.mockRejectedValue(serviceError(status));
      expect(codeOf(await tryPush(f.a1, f.host, f.d1.id))).toBe(
        `502 ${PUSH_ERROR_CODES.AUTH_REJECTED}`,
      );
      expect(await row(f.tenantId, f.d1.id)).toMatchObject({
        failure_count: 1,
        last_success_at: null,
      });
    },
  );

  it.each([500, undefined])(
    'a %s failure: 502 PUSH_DELIVERY_FAILED, the row kept',
    async (status) => {
      const f = await fixture();
      transport.mockRejectedValue(serviceError(status));
      expect(codeOf(await tryPush(f.a1, f.host, f.d1.id))).toBe(
        `502 ${PUSH_ERROR_CODES.DELIVERY_FAILED}`,
      );
      expect(await row(f.tenantId, f.d1.id)).toMatchObject({ failure_count: 1 });
      expect(transport).toHaveBeenCalledTimes(1); // no retry
    },
  );

  it('503 PUSH_TEST_UNAVAILABLE when Redis is unreachable: nothing is sent', async () => {
    const f = await fixture();
    const proxy = await startRedisFaultProxy();
    const faulty = await boot({
      ...config,
      push,
      redis: { ...config.redis, host: '127.0.0.1', port: proxy.port },
    });
    try {
      await proxy.close(); // Redis down for this app: every command fails within its timeout
      expect(codeOf(await tryPush(f.a1, f.host, f.d1.id, faulty))).toBe(
        `503 ${PUSH_ERROR_CODES.TEST_UNAVAILABLE}`,
      );
    } finally {
      await faulty.app.close();
      openDatabase();
    }
    expect(transport).not.toHaveBeenCalled();
  });
});
