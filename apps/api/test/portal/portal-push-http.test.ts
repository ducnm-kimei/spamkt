// S12-03b: customer portal push registration over real HTTP + database (CLAUDE.md invariants 1, 2,
// 7, 8). The device belongs to the CURRENT session only; the principal comes from the cookie, never
// from a body or path. Synthetic endpoints and keys only: none may reach a row in plaintext, an
// audit or outbox row, a log line or a response.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import {
  type DevPushSubscription,
  customerPushStatusSchema,
  PORTAL_SESSION_COOKIE,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { revokeSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { config } from '../support/session-http.js';
import { seedAccount, seedExpiredSession, seedSession } from './portal-account.fixture.js';
import {
  call,
  freshPhone,
  HOST,
  OLD,
  problem,
  type PortalHost,
  rowsOf,
  startPortalApp,
} from './portal-flow.fixture.js';
import { portalWorld } from './portal.fixture.js';

type World = Awaited<ReturnType<typeof portalWorld>>;
const BASE = '/portal/me/push-subscriptions';
let f: World;
let server: Awaited<ReturnType<typeof startPortalApp>>['server'];
let port: number;
let crypto: CryptoService;
const logs: string[] = [];
const secrets: string[] = [];

const point = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return e.getPublicKey().toString('base64url');
};
/** A fresh valid subscription; its endpoint and keys are remembered as secrets to scan for. */
const subscription = (): DevPushSubscription => {
  const value = {
    endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
    keys: { p256dh: point(), auth: randomBytes(16).toString('base64url') },
  };
  secrets.push(value.endpoint, value.keys.p256dh, value.keys.auth);
  return value;
};

async function setEnabled(actor: 'owner' | 'ownerB', enabled: boolean) {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
  const reply = await f.call(actor, 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    enabled,
  });
  expect(reply.status, reply.text).toBe(200);
}

beforeAll(async () => {
  f = await portalWorld();
  await setEnabled('owner', true);
  await setEnabled('ownerB', true);
  ({ server, port } = await startPortalApp(f, { logs }));
  crypto = f.app.get(CryptoService, { strict: false });
});
afterAll(async () => {
  await server?.close();
  await f?.close();
});

const tenantOf = (host: PortalHost) => ({ a: f.ta, b: f.tb, c: f.tc })[host];
async function newUser(host: PortalHost = 'a', accountId?: string, customerId?: string) {
  const tenantId = tenantOf(host);
  const account =
    accountId === undefined
      ? await seedAccount(crypto, tenantId, { phone: freshPhone(), password: OLD })
      : { accountId, customerId: customerId! };
  const session = await seedSession(tenantId, account.accountId);
  return {
    host,
    tenantId,
    accountId: account.accountId,
    customerId: account.customerId,
    sessionId: session.sessionId,
    cookie: session.token,
  };
}
type User = Awaited<ReturnType<typeof newUser>>;

const subscribe = (u: User, body: unknown = { subscription: subscription() }) =>
  call(u.host, 'POST', BASE, { cookie: u.cookie, body });
const unsubscribe = (u: User) => call(u.host, 'DELETE', BASE, { cookie: u.cookie });
const status = (u: User) => call(u.host, 'GET', BASE, { cookie: u.cookie });

type Row = {
  id: string;
  customer_account_id: string;
  customer_session_id: string;
  endpoint_enc: Buffer;
  p256dh_enc: Buffer;
  auth_enc: Buffer;
  endpoint_bidx: Buffer;
};
const subsOf = (tenantId: string, where = sql`true`) =>
  rowsOf<Row>(
    tenantId,
    sql`SELECT id, customer_account_id, customer_session_id, endpoint_enc, p256dh_enc, auth_enc,
      endpoint_bidx FROM customer_push_subscriptions WHERE ${where} ORDER BY created_at, id`,
  );
const subsOfAccount = (u: User) =>
  subsOf(u.tenantId, sql`customer_account_id = ${u.accountId}::uuid`);
const subsOfSession = (u: User) =>
  subsOf(u.tenantId, sql`customer_session_id = ${u.sessionId}::uuid`);
const auditRows = (tenantId: string) =>
  rowsOf<{ row: string; object_id: string | null; after: Record<string, unknown> | null }>(
    tenantId,
    sql`SELECT to_jsonb(a)::text AS row, a.object_id, a.after FROM audit_logs a
      WHERE a.action = 'portal.push_subscription_changed' ORDER BY a.created_at, a.id`,
  );
const outboxText = (tenantId: string) =>
  rowsOf<{ row: string }>(tenantId, sql`SELECT to_jsonb(o)::text AS row FROM outbox_events o`);

describe('POST /portal/me/push-subscriptions', () => {
  it('registers the device: 204, one encrypted row, an audit of ids and action only', async () => {
    const u = await newUser();
    const body = { subscription: subscription() };
    const reply = await subscribe(u, body);
    expect(reply.status, reply.text).toBe(204);
    expect(reply.text).toBe('');
    expect(reply.headers['cache-control']).toBe('no-store');
    const rows = await subsOfAccount(u);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.customer_session_id).toBe(u.sessionId);
    for (const column of [row.endpoint_enc, row.p256dh_enc, row.auth_enc, row.endpoint_bidx]) {
      for (const secret of [body.subscription.endpoint, ...Object.values(body.subscription.keys)]) {
        expect(column.includes(Buffer.from(secret)), 'plaintext in a column').toBe(false);
      }
    }
    const audits = (await auditRows(u.tenantId)).filter((a) => a.object_id === row.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.after).toEqual({ action: 'registered' });
    expect(audits[0]!.row).toContain(u.customerId);
    const outbox = (await outboxText(u.tenantId)).map((o) => o.row).join('\n');
    for (const secret of secrets) {
      expect(audits[0]!.row.includes(secret), 'secret in audit').toBe(false);
      expect(outbox.includes(secret), 'secret in outbox').toBe(false);
      expect(
        logs.some((line) => line.includes(secret)),
        'secret in a log line',
      ).toBe(false);
    }
  });

  it('a repeat from the same session keeps one row with the same id', async () => {
    const u = await newUser();
    const body = { subscription: subscription() };
    expect((await subscribe(u, body)).status).toBe(204);
    const first = await subsOfAccount(u);
    expect((await subscribe(u, body)).status).toBe(204);
    const second = await subsOfAccount(u);
    expect(second.map((r) => r.id)).toEqual(first.map((r) => r.id));
    expect(second).toHaveLength(1);
  });

  it('refuses a request without a live session: 401 PORTAL_SESSION_INVALID, nothing written', async () => {
    const u = await newUser();
    const revoked = await newUser();
    await withTenant(revoked.tenantId, (tx) => revokeSession(tx, revoked.sessionId, 'logout'));
    const expired = await seedExpiredSession(u.tenantId, u.accountId);
    const body = JSON.stringify({ subscription: subscription() });
    const attempts: [string, string | undefined, Record<string, string>][] = [
      ['no cookie', undefined, {}],
      ['revoked cookie', revoked.cookie, {}],
      ['expired cookie', expired, {}],
      ['staff bearer only', undefined, { authorization: `Bearer ${f.actors.owner.token}` }],
      ['cookie of tenant A on host B', u.cookie, {}],
    ];
    for (const [label, cookie, headers] of attempts) {
      const host = label.endsWith('host B') ? 'b' : 'a';
      const reply = await send(port, 'POST', `${HOST[host]}:${port}`, BASE, {
        body,
        headers: {
          ...(cookie === undefined ? {} : { cookie: `${PORTAL_SESSION_COOKIE}=${cookie}` }),
          ...headers,
        },
      });
      expect(reply.status, label).toBe(401);
      expect(problem(reply).code, label).toBe('PORTAL_SESSION_INVALID');
    }
    expect(await subsOfAccount(u)).toHaveLength(0);
    expect(await subsOfAccount(revoked)).toHaveLength(0);
    expect(await subsOf(f.tb)).toHaveLength(0);
  });

  it('answers 404 PORTAL_UNAVAILABLE when the plan lacks the portal or it is disabled', async () => {
    const token = randomBytes(32).toString('base64url');
    const noPlan = await call('c', 'POST', BASE, {
      cookie: token,
      body: { subscription: subscription() },
    });
    expect(noPlan.status).toBe(404);
    expect(problem(noPlan).code).toBe('PORTAL_UNAVAILABLE');
    const u = await newUser();
    await setEnabled('owner', false);
    try {
      for (const [method, path] of [
        ['POST', BASE],
        ['DELETE', BASE],
        ['GET', BASE],
      ] as const) {
        const reply = await call('a', method, path, {
          cookie: u.cookie,
          ...(method === 'POST' ? { body: { subscription: subscription() } } : {}),
        });
        expect(reply.status, method).toBe(404);
        expect(problem(reply).code, method).toBe('PORTAL_UNAVAILABLE');
      }
    } finally {
      await setEnabled('owner', true);
    }
    expect(await subsOfAccount(u)).toHaveLength(0);
  });

  it('refuses a bad body with 400 BAD_REQUEST and writes nothing', async () => {
    const u = await newUser();
    const good = subscription();
    const bodies: [string, unknown][] = [
      ['empty object', {}],
      ['no keys', { subscription: { endpoint: good.endpoint } }],
      [
        'endpoint outside the allowlist',
        { subscription: { ...good, endpoint: 'https://evil.example/push/x' } },
      ],
      ['http endpoint', { subscription: { ...good, endpoint: 'http://fcm.googleapis.com/x' } }],
      ['bad p256dh', { subscription: { ...good, keys: { ...good.keys, p256dh: 'AAAA' } } }],
      ['extra top-level key', { subscription: good, customerId: randomUUID() }],
      ['extra subscription key', { subscription: { ...good, expirationTime: null, extra: 1 } }],
    ];
    for (const [label, body] of bodies) {
      const reply = await subscribe(u, body);
      expect(reply.status, label).toBe(400);
      expect(problem(reply).code, label).toBe('BAD_REQUEST');
    }
    expect(await subsOfAccount(u)).toHaveLength(0);
  });

  it('moves a known endpoint to another customer of the tenant: the old row is gone', async () => {
    const a = await newUser();
    const b = await newUser();
    const body = { subscription: subscription() };
    expect((await subscribe(a, body)).status).toBe(204);
    const [old] = await subsOfAccount(a);
    expect((await subscribe(b, body)).status).toBe(204);
    expect(await subsOfAccount(a)).toHaveLength(0);
    const rows = await subsOfAccount(b);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).not.toBe(old!.id);
    expect(rows[0]!.customer_session_id).toBe(b.sessionId);
    expect(rows[0]!.endpoint_bidx.equals(old!.endpoint_bidx)).toBe(true);
  });

  it('moves a known endpoint between two sessions of the same account', async () => {
    const first = await newUser();
    const second = await newUser('a', first.accountId, first.customerId);
    const body = { subscription: subscription() };
    expect((await subscribe(first, body)).status).toBe(204);
    expect((await subscribe(second, body)).status).toBe(204);
    expect(await subsOfSession(first)).toHaveLength(0);
    expect(await subsOfSession(second)).toHaveLength(1);
  });

  it('keeps tenants apart: the same endpoint in tenant B is its own row and B cannot touch A', async () => {
    const a = await newUser('a');
    const b = await newUser('b');
    const body = { subscription: subscription() };
    expect((await subscribe(a, body)).status).toBe(204);
    expect((await subscribe(b, body)).status).toBe(204);
    expect(await subsOfAccount(a)).toHaveLength(1);
    expect(await subsOfAccount(b)).toHaveLength(1);
    expect((await unsubscribe(b)).status).toBe(204);
    expect(await subsOfAccount(a)).toHaveLength(1);
    expect(await subsOfAccount(b)).toHaveLength(0);
    // A's cookie on B's host is no session there: it neither lists nor deletes anything.
    const foreign = await call('b', 'DELETE', BASE, { cookie: a.cookie });
    expect(foreign.status).toBe(401);
    expect(await subsOfAccount(a)).toHaveLength(1);
  });

  it('refuses cross-origin POST and DELETE with 403 and writes nothing', async () => {
    const u = await newUser();
    const foreign = { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' };
    const cookie = `${PORTAL_SESSION_COOKIE}=${u.cookie}`;
    const post = await send(port, 'POST', `${HOST.a}:${port}`, BASE, {
      body: JSON.stringify({ subscription: subscription() }),
      headers: { cookie, ...foreign },
    });
    expect(post.status).toBe(403);
    expect(await subsOfAccount(u)).toHaveLength(0);
    expect((await subscribe(u)).status).toBe(204);
    const del = await send(port, 'DELETE', `${HOST.a}:${port}`, BASE, {
      headers: { cookie, ...foreign },
    });
    expect(del.status).toBe(403);
    expect(await subsOfAccount(u)).toHaveLength(1);
  });

  it('refuses a registration with the cookie of a session revoked meanwhile, leaving no row', async () => {
    const u = await newUser();
    await withTenant(u.tenantId, (tx) => revokeSession(tx, u.sessionId, 'logout'));
    const reply = await subscribe(u);
    expect(reply.status).toBe(401);
    expect(problem(reply).code).toBe('PORTAL_SESSION_INVALID');
    expect(await subsOfAccount(u)).toHaveLength(0);
  });

  it('keeps the 10 newest devices of the account when an 11th registers', async () => {
    const first = await newUser();
    const ids: string[] = [];
    for (let n = 0; n < 11; n++) {
      // One device per session: a session's new endpoint replaces its old one.
      const u = n === 0 ? first : await newUser('a', first.accountId, first.customerId);
      expect((await subscribe(u)).status).toBe(204);
      const known = new Set(ids);
      const added = (await subsOfAccount(u)).map((r) => r.id).filter((id) => !known.has(id));
      expect(added.length, `registration ${n}`).toBeGreaterThanOrEqual(1);
      ids.push(...added.filter((id) => !known.has(id)));
    }
    const rows = await subsOfAccount(first);
    expect(rows).toHaveLength(10);
    const left = new Set(rows.map((r) => r.id));
    expect(left.has(ids[ids.length - 1]!), 'newest kept').toBe(true);
    expect(left.has(ids[0]!), 'oldest evicted').toBe(false);
  });

  it('a new endpoint of the same session replaces its old row: one row, one audit per call', async () => {
    const u = await newUser();
    const one = { subscription: subscription() };
    const two = { subscription: subscription() };
    expect((await subscribe(u, one)).status).toBe(204);
    const oldBidx = (await subsOfSession(u))[0]!.endpoint_bidx;
    expect((await subscribe(u, two)).status).toBe(204);
    const rows = await subsOfSession(u);
    expect(rows).toHaveLength(1);
    const hex = await withTenant(u.tenantId, (tx) =>
      crypto.blindIndex(
        tx,
        u.tenantId,
        new Sensitive(two.subscription.endpoint),
        'customer_push_endpoint',
      ),
    );
    expect(rows[0]!.endpoint_bidx.equals(Buffer.from(hex!, 'hex'))).toBe(true);
    expect(rows[0]!.endpoint_bidx.equals(oldBidx)).toBe(false);
    expect(await subsOf(u.tenantId, sql`endpoint_bidx = ${oldBidx}`)).toHaveLength(0);
    const audits = (await auditRows(u.tenantId)).filter((a) => a.row.includes(u.customerId));
    expect(audits.filter((a) => a.after?.action === 'registered')).toHaveLength(2);
    expect(audits.filter((a) => a.after?.action === 'removed')).toHaveLength(0);
  });

  it('serializes concurrent registrations of two sessions of one account at the device cap', async () => {
    const first = await newUser();
    const second = await newUser('a', first.accountId, first.customerId);
    for (let n = 0; n < 8; n++) {
      const other = await newUser('a', first.accountId, first.customerId);
      expect((await subscribe(other)).status).toBe(204);
    }
    expect((await subscribe(first)).status).toBe(204);
    expect(await subsOfAccount(first)).toHaveLength(9);
    const replies = await Promise.all([subscribe(first), subscribe(second)]);
    expect(replies.map((r) => r.status)).toEqual([204, 204]);
    expect(await subsOfAccount(first)).toHaveLength(10);
  });
});

describe('DELETE /portal/me/push-subscriptions', () => {
  it('removes only the devices of the current session, audits each, and is idempotent', async () => {
    const first = await newUser();
    const second = await newUser('a', first.accountId, first.customerId);
    expect((await subscribe(first)).status).toBe(204);
    expect((await subscribe(second)).status).toBe(204);
    const [mine] = await subsOfSession(first);
    const reply = await unsubscribe(first);
    expect(reply.status, reply.text).toBe(204);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(await subsOfSession(first)).toHaveLength(0);
    expect(await subsOfSession(second)).toHaveLength(1);
    const audits = (await auditRows(first.tenantId)).filter((a) => a.object_id === mine!.id);
    expect(audits.map((a) => a.after)).toEqual([{ action: 'registered' }, { action: 'removed' }]);
    const again = await unsubscribe(first);
    expect(again.status).toBe(204);
    expect((await auditRows(first.tenantId)).filter((a) => a.object_id === mine!.id)).toHaveLength(
      2,
    );
    expect(await subsOfSession(second)).toHaveLength(1);
  });

  it('refuses without a live session', async () => {
    const reply = await call('a', 'DELETE', BASE);
    expect(reply.status).toBe(401);
    expect(problem(reply).code).toBe('PORTAL_SESSION_INVALID');
  });
});

describe('GET /portal/me/push-subscriptions', () => {
  it('tells the VAPID key and whether this session subscribed, never any device data', async () => {
    const u = await newUser();
    const read = async () => {
      const reply = await status(u);
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      for (const secret of secrets) expect(reply.text.includes(secret)).toBe(false);
      return customerPushStatusSchema.parse(JSON.parse(reply.text));
    };
    const before = await read();
    expect(before.subscribed).toBe(false);
    expect(before.vapidPublicKey).toBe(config.push?.publicKey ?? null);
    expect((await subscribe(u)).status).toBe(204);
    expect((await read()).subscribed).toBe(true);
    // Another session of the account has no device of its own: its state is its own.
    const other = await newUser('a', u.accountId, u.customerId);
    expect(customerPushStatusSchema.parse(JSON.parse((await status(other)).text)).subscribed).toBe(
      false,
    );
    expect((await unsubscribe(u)).status).toBe(204);
    expect((await read()).subscribed).toBe(false);
  });

  it('refuses without a live session', async () => {
    const reply = await call('a', 'GET', BASE);
    expect(reply.status).toBe(401);
    expect(problem(reply).code).toBe('PORTAL_SESSION_INVALID');
  });
});
