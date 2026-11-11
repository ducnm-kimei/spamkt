// S3-14a: real HTTP and Compose spa_app transactions; no external push calls.
import 'reflect-metadata';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { pushDeviceSchema, pushDeviceListSchema, type DevPushSubscription } from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import type { ApiPushConfig } from '../../src/platform/config/config.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import {
  config,
  signedIn,
  openSession,
  type SignedIn,
  type Server,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

vi.mock('web-push', () => ({ default: { sendNotification: vi.fn() } }));
const point = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return e.getPublicKey().toString('base64url');
};
const push: ApiPushConfig = {
  publicKey: point(),
  subject: 'mailto:synthetic@spamkt.vn',
  privateKey: () => 'synthetic-private-key',
};
const secrets: string[] = [];
const subscription = (): DevPushSubscription => {
  const path = randomUUID();
  const value = {
    endpoint: `https://fcm.googleapis.com/fcm/send/${path}`,
    keys: { p256dh: point(), auth: randomBytes(16).toString('base64url') },
  };
  secrets.push(path, value.endpoint, value.keys.p256dh, value.keys.auth);
  return value;
};
let server: Server;
let crypto: CryptoService;
const lines: string[] = [];
const replies: string[] = [];
const hosts = new Map<string, string>();
const base = '/push/subscriptions';
async function request(
  host: string,
  actor: SignedIn | undefined,
  method: 'GET' | 'POST' | 'DELETE',
  path = base,
  body?: unknown,
  userAgent = 'synthetic Android Mobile',
): Promise<Reply> {
  const reply = await send(server.port, method, `${host}:${server.port}`, path, {
    body: body === undefined ? null : JSON.stringify(body),
    lines: [
      ...(actor ? [['authorization', `Bearer ${actor.token}`] as [string, string]] : []),
      ['user-agent', userAgent],
    ],
  });
  replies.push(reply.text);
  expect(reply.headers['cache-control']).toBe('no-store');
  return reply;
}
const register = (host: string, actor: SignedIn, sub = subscription()) =>
  request(host, actor, 'POST', base, { subscription: sub });
const list = async (host: string, actor: SignedIn) => {
  const reply = await request(host, actor, 'GET');
  expect(reply.status).toBe(200);
  return pushDeviceListSchema.parse(JSON.parse(reply.text));
};
async function fixture() {
  const tenantId = await createTestTenant('Push HTTP');
  const host = `${randomUUID()}.spa.localhost`;
  hosts.set(host, tenantId);
  return { tenantId, host, a: await signedIn(tenantId, 'A'), b: await signedIn(tenantId, 'B') };
}
interface Stored {
  id: string;
  user_id: string;
  session_id: string;
  endpoint_enc: Buffer;
  p256dh_enc: Buffer;
  auth_enc: Buffer;
  endpoint_bidx: Buffer;
  key_version: number;
}
const rows = (tenant: string) =>
  withTenant(
    tenant,
    async (tx) =>
      (await tx.execute(sql`SELECT * FROM push_subscriptions`)).rows as unknown as Stored[],
  );
async function decrypt(tenant: string, row: Stored) {
  return withTenant(tenant, async (tx) => {
    const values: string[] = [];
    for (const column of ['endpoint_enc', 'p256dh_enc', 'auth_enc'] as const) {
      const value = (
        await crypto.decrypt(tx, tenant, `push_subscriptions.${column}:${row.id}`, row[column])
      ).reveal();
      values.push(value.toString('utf8'));
      value.fill(0);
    }
    return values;
  });
}
beforeAll(async () => {
  const app = await createApp(
    { ...config, push },
    createLogger('debug', { write: (line) => void lines.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts.get((req.headers.host ?? '').split(':')[0]!)!,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  crypto = app.get(CryptoService);
});
afterEach(() => {
  for (const text of [...lines, ...replies])
    for (const secret of secrets) expect(text).not.toContain(secret);
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('own push subscriptions', () => {
  it('registers/lists/deletes only the caller devices, with identical scoped 404s', async () => {
    const f = await fixture();
    const other = await fixture();
    const reply = await register(f.host, f.a);
    expect(reply.status).toBe(200);
    const device = pushDeviceSchema.parse(JSON.parse(reply.text));
    expect(device).toMatchObject({ current: true, platform: 'android', deviceLabel: 'Android' });
    expect(JSON.parse(reply.text)).not.toHaveProperty('endpoint');
    expect(JSON.parse(reply.text)).not.toHaveProperty('keys');
    expect(await list(f.host, f.a)).toEqual({ items: [device], vapidPublicKey: push.publicKey });
    expect((await list(f.host, f.b)).items).toEqual([]);
    const missing = [];
    for (const [host, actor, id] of [
      [f.host, f.b, device.id],
      [other.host, other.a, device.id],
      [f.host, f.a, 'malformed'],
      [f.host, f.a, randomUUID()],
    ] as const) {
      const r = await request(host, actor, 'DELETE', `${base}/${id}`);
      expect(r.status).toBe(404);
      const body = JSON.parse(r.text) as Record<string, unknown>;
      delete body.requestId;
      missing.push(body);
    }
    for (const body of missing) expect(body).toEqual(missing[0]);
    expect(await rows(f.tenantId)).toHaveLength(1);
    expect((await request(f.host, f.a, 'DELETE', `${base}/${device.id}`)).status).toBe(204);
    expect(await rows(f.tenantId)).toHaveLength(0);
  });
  it('labels a real Android Chrome User-Agent (Linux token first) as android', async () => {
    const f = await fixture();
    const ua =
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36';
    const reply = await request(f.host, f.a, 'POST', base, { subscription: subscription() }, ua);
    expect(reply.status).toBe(200);
    expect(pushDeviceSchema.parse(JSON.parse(reply.text))).toMatchObject({
      platform: 'android',
      deviceLabel: 'Android',
    });
  });
  it('requires authentication for every route (no functional permission applies)', async () => {
    const f = await fixture();
    for (const method of ['GET', 'POST', 'DELETE'] as const) {
      expect(
        (
          await request(
            f.host,
            undefined,
            method,
            method === 'DELETE' ? `${base}/${randomUUID()}` : base,
            method === 'POST' ? { subscription: subscription() } : undefined,
          )
        ).status,
      ).toBe(401);
    }
  });
  it('takes ownership from the token and rejects body identity fields', async () => {
    const f = await fixture();
    const sub = subscription();
    for (const field of ['userId', 'sessionId', 'tenantId'])
      expect(
        (await request(f.host, f.a, 'POST', base, { subscription: sub, [field]: randomUUID() }))
          .status,
      ).toBe(400);
    expect(await rows(f.tenantId)).toHaveLength(0);
    expect((await register(f.host, f.a, sub)).status).toBe(200);
    expect((await rows(f.tenantId))[0]).toMatchObject({ user_id: f.a.userId, session_id: f.a.sid });
  });
  it('keeps the row id and blind index on transfer and binds all new encrypted keys to that id', async () => {
    const f = await fixture();
    const sub = subscription();
    expect((await register(f.host, f.a, sub)).status).toBe(200);
    const first = (await rows(f.tenantId))[0]!;
    expect(first.endpoint_enc.includes(Buffer.from(sub.endpoint))).toBe(false);
    expect(await decrypt(f.tenantId, first)).toEqual([
      sub.endpoint,
      sub.keys.p256dh,
      sub.keys.auth,
    ]);
    const next = { ...subscription(), endpoint: sub.endpoint };
    expect((await register(f.host, f.b, next)).status).toBe(200);
    const transferred = (await rows(f.tenantId))[0]!;
    expect(transferred).toMatchObject({
      id: first.id,
      user_id: f.b.userId,
      session_id: f.b.sid,
      endpoint_bidx: first.endpoint_bidx,
    });
    expect(await decrypt(f.tenantId, transferred)).toEqual([
      sub.endpoint,
      next.keys.p256dh,
      next.keys.auth,
    ]);
    expect((await list(f.host, f.a)).items).toEqual([]);
  });
  it('evicts oldest registration at ten and refreshes eviction order on re-registration', async () => {
    const f = await fixture();
    const subs = Array.from({ length: 12 }, subscription);
    const ids: string[] = [];
    for (const sub of subs.slice(0, 11)) {
      const r = await register(f.host, f.a, sub);
      expect(r.status).toBe(200);
      ids.push(pushDeviceSchema.parse(JSON.parse(r.text)).id);
    }
    expect(await rows(f.tenantId)).toHaveLength(10);
    expect((await rows(f.tenantId)).map((r) => r.id)).not.toContain(ids[0]);
    expect((await list(f.host, f.a)).items).toHaveLength(10);
    expect((await register(f.host, f.a, subs[1]!)).status).toBe(200);
    expect((await register(f.host, f.a, subs[11]!)).status).toBe(200);
    const kept = (await rows(f.tenantId)).map((r) => r.id);
    expect(kept).toContain(ids[1]);
    expect(kept).not.toContain(ids[2]);
  });
  it('lists live sessions only and identifies the calling session', async () => {
    const f = await fixture();
    const a2 = await openSession(f.tenantId, f.a.userId);
    await register(f.host, f.a);
    const r = await register(f.host, a2);
    expect(r.status).toBe(200);
    const second = pushDeviceSchema.parse(JSON.parse(r.text));
    expect((await list(f.host, f.a)).items.find((d) => d.id === second.id)?.current).toBe(false);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'self' WHERE id = ${a2.sid} AND user_id = ${f.a.userId}`,
      ),
    );
    const page = await list(f.host, f.a);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.current).toBe(true);
  });
  it('serializes ten registrations of one endpoint across two users without corrupting AAD', async () => {
    const f = await fixture();
    const sub = subscription();
    const out = await Promise.all(
      Array.from({ length: 10 }, (_, i) => register(f.host, i % 2 ? f.a : f.b, sub)),
    );
    for (const r of out) expect([200, 409]).toContain(r.status);
    const stored = await rows(f.tenantId);
    expect(stored).toHaveLength(1);
    expect(await decrypt(f.tenantId, stored[0]!)).toEqual([
      sub.endpoint,
      sub.keys.p256dh,
      sub.keys.auth,
    ]);
  });
  it('uses separate tenant blind indexes for the same endpoint', async () => {
    const f = await fixture();
    const other = await fixture();
    const sub = subscription();
    expect((await register(f.host, f.a, sub)).status).toBe(200);
    expect((await register(other.host, other.a, sub)).status).toBe(200);
    const a = (await rows(f.tenantId))[0]!;
    const b = (await rows(other.tenantId))[0]!;
    expect(a.id).not.toBe(b.id);
    expect(a.endpoint_bidx.equals(b.endpoint_bidx)).toBe(false);
    expect((await list(f.host, f.a)).items.map((d) => d.id)).toEqual([a.id]);
    expect((await list(other.host, other.a)).items.map((d) => d.id)).toEqual([b.id]);
  });
});

// S3-14b: audit push.subscription_changed (ids and the action code only) and dead-session cleanup.
interface AuditRow {
  object_id: string;
  object_type: string;
  actor_id: string;
  before: unknown;
  after: unknown;
  text: string;
}
const audits = (tenant: string) =>
  withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute(sql`SELECT object_id, object_type, actor_id, before, after,
          concat(before::text, after::text) AS text FROM audit_logs
          WHERE action = 'push.subscription_changed' ORDER BY created_at, id`)
      ).rows as unknown as AuditRow[],
  );
const actionsOf = (list: AuditRow[], id: string) =>
  list.filter((a) => a.object_id === id).map((a) => (a.after as { action: string }).action);
describe('push.subscription_changed audit (S3-14b)', () => {
  it('records registered (new and transferred), removed and evicted with ids only', async () => {
    const f = await fixture();
    const sub = subscription();
    const first = pushDeviceSchema.parse(JSON.parse((await register(f.host, f.a, sub)).text));
    expect(
      (await register(f.host, f.b, { ...subscription(), endpoint: sub.endpoint })).status,
    ).toBe(200);
    let list = await audits(f.tenantId);
    expect(actionsOf(list, first.id)).toEqual(['registered', 'registered']);
    expect(list.map((a) => a.actor_id)).toEqual([f.a.userId, f.b.userId]);
    expect((await request(f.host, f.b, 'DELETE', `${base}/${first.id}`)).status).toBe(204);
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) {
      const r = await register(f.host, f.a);
      expect(r.status).toBe(200);
      ids.push(pushDeviceSchema.parse(JSON.parse(r.text)).id);
    }
    list = await audits(f.tenantId);
    expect(actionsOf(list, first.id)).toEqual(['registered', 'registered', 'removed']);
    expect(actionsOf(list, ids[0]!)).toEqual(['registered', 'evicted']);
    for (const id of ids.slice(1)) expect(actionsOf(list, id)).toEqual(['registered']);
    for (const row of list) {
      expect(row.object_type).toBe('push_subscription');
      expect(row.before).toBeNull();
      expect(Object.keys(row.after as object)).toEqual(['action']);
      for (const secret of secrets) expect(row.text).not.toContain(secret);
    }
  });
  it('a new registration drops the rows of the caller dead sessions, without audit', async () => {
    const f = await fixture();
    const a2 = await openSession(f.tenantId, f.a.userId);
    const dead = pushDeviceSchema.parse(JSON.parse((await register(f.host, a2)).text));
    const other = pushDeviceSchema.parse(JSON.parse((await register(f.host, f.b)).text));
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`UPDATE user_sessions SET idle_expires_at = now()
        WHERE id = ${a2.sid} AND user_id = ${f.a.userId}`),
    );
    expect((await list(f.host, f.a)).items).toEqual([]);
    expect((await register(f.host, f.a)).status).toBe(200);
    const kept = (await rows(f.tenantId)).map((r) => r.id);
    expect(kept).not.toContain(dead.id);
    expect(kept).toContain(other.id);
    expect(actionsOf(await audits(f.tenantId), dead.id)).toEqual(['registered']);
  });
});
