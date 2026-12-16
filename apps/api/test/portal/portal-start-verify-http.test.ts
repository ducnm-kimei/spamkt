// S11-03c: customer portal auth/start (one neutral 202) and auth/verify (code -> one-time ticket)
// over real HTTP + database (CLAUDE.md invariants 1, 7, 8). Codes are seeded with issueCode, the
// library S11-04/06 call later, so verify is checked against it byte for byte. Synthetic phones and
// codes only; no external service (the start dispatcher is the default no-op, spied on).
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  normalizePhone,
  portalAuthStartResponseSchema,
  portalAuthVerifyResponseSchema,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  PORTAL_AUTH_START_DISPATCHER,
  type PortalAuthStartDispatcher,
} from '../../src/modules/portal/auth/auth-start-dispatcher.js';
import {
  customerProofKey,
  digestCustomerCode,
  digestSecretToken,
} from '../../src/modules/portal/auth/customer-proof-crypto.js';
import { issueCode } from '../../src/modules/portal/auth/customer-proof.repository.js';
import { phoneBlindIndex } from '../../src/modules/customer/customer-write.service.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { withTenant } from '../../src/platform/db/index.js';
import { setTenantStatus } from '../support/bare-tenant-fixture.js';
import { send, type Reply } from '../support/http.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';
import { config } from '../support/session-http.js';
import { seedAccount, type SeededAccount } from './portal-account.fixture.js';
import { portalWorld } from './portal.fixture.js';

// Pass-through spy on withTenant: around the wrapped work, inside the same real transaction
// (before COMMIT), it records whether Postgres assigned an xid and whether the work WROTE WAL
// (`pg_current_wal_insert_lsn()` advanced). COMMIT waits for the WAL flush only when the
// transaction has an xid AND wrote WAL; an xid alone (e.g. an UPDATE matching 0 rows) still commits
// asynchronously, so the two shapes differ measurably in time (an oracle for "a live code exists").
type TxRecord = { tenantId: string; xidAssigned?: boolean; walWritten?: boolean };
const txSpy = vi.hoisted(() => ({ txs: [] as TxRecord[] }));
vi.mock('../../src/platform/db/index.js', async (importOriginal) => {
  const actual = await importOriginal<{ withTenant: typeof withTenant }>();
  const { sql: q } = await import('drizzle-orm');
  type Work = Parameters<typeof withTenant>[1];
  type Tx = Parameters<Work>[0];
  return {
    ...actual,
    withTenant: ((tenantId: string, fn: Work) => {
      const record: TxRecord = { tenantId };
      txSpy.txs.push(record);
      return actual.withTenant(tenantId, async (tx: Tx) => {
        const lsn = async () =>
          (await tx.execute<{ lsn: string }>(q`SELECT pg_current_wal_insert_lsn()::text AS lsn`))
            .rows[0]!.lsn;
        const before = await lsn();
        const result = await fn(tx);
        record.walWritten = (await lsn()) !== before;
        const { rows } = await tx.execute<{ xid: string | null }>(
          q`SELECT txid_current_if_assigned()::text AS xid`,
        );
        record.xidAssigned = rows[0]!.xid !== null;
        return result;
      });
    }) as typeof actual.withTenant,
  };
});

type World = Awaited<ReturnType<typeof portalWorld>>;
type Server = Awaited<ReturnType<typeof createApp>>;
const HOST = { a: 'proof-a.spa.localhost', b: 'proof-b.spa.localhost', c: 'proof-c.spa.localhost' };
const KEY = customerProofKey(config.auth!.jwtSecret);
let f: World;
let app: Server;
let port = 0;
let ipSeq = 0;
let phoneSeq = 0;
let alice: SeededAccount;
let crypto: CryptoService;

const freshIp = () => `198.51.100.${(ipSeq++ % 250) + 1}`;
const freshPhone = () => `0938${String(phoneSeq++).padStart(6, '0')}`;
const e164Of = (phone: string) => normalizePhone(phone)!;
const mapTenants = () => ({ [HOST.a]: f.ta, [HOST.b]: f.tb, [HOST.c]: f.tc });
const start = async (override: Partial<typeof config> = {}) => {
  const hosts = mapTenants() as Record<string, string>;
  const server = await createApp(
    { ...config, trustProxy: ['loopback'], ...override },
    createLogger('silent'),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? f.ta,
      },
    },
  );
  await server.listen(0, '127.0.0.1');
  return { server, port: (server.getHttpServer().address() as AddressInfo).port };
};
const call = (
  host: keyof typeof HOST,
  path: string,
  opts: {
    body?: unknown;
    ip?: string;
    at?: number;
    headers?: Record<string, string | undefined>;
  } = {},
) =>
  send(opts.at ?? port, 'POST', `${HOST[host]}:${opts.at ?? port}`, path, {
    headers: { 'x-forwarded-for': opts.ip ?? freshIp(), ...opts.headers },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
const startCall = (host: keyof typeof HOST, phone: string, purpose = 'register', ip?: string) =>
  call(host, '/portal/auth/start', { body: { phone, purpose }, ...(ip ? { ip } : {}) });
const verify = (
  host: keyof typeof HOST,
  phone: string,
  code: string,
  purpose = 'register',
  ip?: string,
) => call(host, '/portal/auth/verify', { body: { phone, purpose, code }, ...(ip ? { ip } : {}) });
const problem = (reply: Reply) => JSON.parse(reply.text) as { code: string };
const bodyOf = (reply: Reply) => reply.text.replace(/"requestId":"[^"]*"/, '');

const senderOf = (tenantId: string) => (tenantId === f.ta ? f.acctOk : f.acctB);
/** A live code of the phone, through the library S11-04/06 use. */
const issue = (
  tenantId: string,
  phone: string,
  code: string,
  opts: { source?: 'remote' | 'counter'; purpose?: 'register' | 'reset' } = {},
) =>
  withTenant(tenantId, (tx) =>
    issueCode(tx, crypto, KEY, {
      tenantId,
      phoneE164: new Sensitive(e164Of(phone)),
      purpose: opts.purpose ?? 'register',
      source: opts.source ?? 'remote',
      code,
      ...(opts.source === 'counter'
        ? { issuedBy: f.actors.owner.userId, customerId: alice.customerId }
        : { senderChannelAccountId: senderOf(tenantId), lookupUid: 'synthetic-uid' }),
    }),
  );
/** A remote code that expires in one second (issueCode always gives the full lifetime). */
const issueShortLived = (phone: string, code: string) =>
  withTenant(f.ta, async (tx) => {
    const id = uuidv7();
    const bidx = await phoneBlindIndex(crypto, tx, f.ta, e164Of(phone));
    const digest = digestCustomerCode(
      KEY,
      {
        tenantId: f.ta,
        codeId: id,
        purpose: 'register',
        source: 'remote',
        phoneBidxHex: bidx.toString('hex'),
        senderChannelAccountId: f.acctOk,
        lookupUid: 'synthetic-uid',
      },
      code,
    );
    await tx.execute(sql`INSERT INTO customer_verification_codes
      (id, tenant_id, phone_enc, phone_bidx, key_version, purpose, source, sender_channel_account_id,
       lookup_uid, code_digest, digest_key_version, expires_at, resend_after)
      VALUES (${id}::uuid, ${f.ta}::uuid, ${randomBytes(33)}, ${bidx}, 1, 'register', 'remote',
        ${f.acctOk}::uuid, 'synthetic-uid', ${digest}, 1, now() + interval '1 second', now())`);
    return id;
  });
type CodeRow = {
  consumed_at: Date | null;
  invalidated_at: Date | null;
  failed_count: number;
};
const codeRow = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<CodeRow>(sql`SELECT consumed_at, invalidated_at, failed_count
      FROM customer_verification_codes WHERE id = ${id}::uuid`);
    return rows[0]!;
  });
const tickets = (tenantId: string, codeId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ token_digest: Buffer }>(sql`SELECT token_digest
      FROM customer_verification_tickets WHERE verification_code_id = ${codeId}::uuid`);
    return rows;
  });
const auditRows = (tenantId: string, action: string, objectId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ after: Record<string, unknown>; text: string }>(
      sql`SELECT after, audit_logs::text AS text FROM audit_logs
        WHERE action = ${action} AND object_id = ${objectId}::uuid`,
    );
    return rows;
  });
const setPortal = async (enabled: boolean) => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call('owner', 'GET')).text));
  const reply = await f.call('owner', 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    enabled,
  });
  expect(reply.status, reply.text).toBe(200);
};
/** Replaces dispatch of the running app with a spy; returns the inputs it received. */
const spyDispatcher = (server: Server, never = false) => {
  const dispatcher = server.get<PortalAuthStartDispatcher>(PORTAL_AUTH_START_DISPATCHER, {
    strict: false,
  });
  const seen: Parameters<PortalAuthStartDispatcher['dispatch']>[0][] = [];
  vi.spyOn(dispatcher, 'dispatch').mockImplementation((input) => {
    seen.push(input);
    return (never ? new Promise(() => undefined) : undefined) as never;
  });
  return seen;
};

beforeAll(async () => {
  f = await portalWorld();
  await setPortal(true);
  ({ server: app, port } = await start());
  crypto = f.app.get(CryptoService, { strict: false });
  alice = await seedAccount(crypto, f.ta, { phone: '0901234789', password: 'Correct-horse-9' });
});
afterAll(async () => {
  vi.restoreAllMocks();
  await app?.close();
  await f?.close();
});

describe('auth/start', () => {
  it('answers a known phone, an unknown phone and an exhausted limiter with one identical 202', async () => {
    const replies = [await startCall('a', alice.phone), await startCall('a', freshPhone())];
    const busy = freshPhone();
    for (let i = 0; i < 3; i++) await startCall('a', busy);
    replies.push(await startCall('a', busy)); // the 4th call of one phone: over its limit
    for (const reply of replies) {
      expect(reply.status, reply.text).toBe(202);
      expect(reply.headers['retry-after']).toBeUndefined();
      expect(portalAuthStartResponseSchema.parse(JSON.parse(reply.text))).toEqual({
        status: 'accepted',
      });
    }
    expect(new Set(replies.map((r) => r.text))).toEqual(new Set(['{"status":"accepted"}']));
  });

  it('hands a Sensitive phone to the dispatcher only when no limit refused, never awaiting it', async () => {
    const seen = spyDispatcher(app, true); // dispatch returns a promise that never settles
    const phone = freshPhone();
    for (let i = 0; i < 4; i++) {
      const reply = await startCall('a', phone);
      expect(reply.status, reply.text).toBe(202);
    }
    expect(seen).toHaveLength(3); // the 4th was over the phone limit: nothing dispatched
    for (const input of seen) {
      expect(Sensitive.is(input.phone)).toBe(true);
      expect(input.phone.reveal()).toBe(e164Of(phone));
      expect(input).toMatchObject({ tenantId: f.ta, purpose: 'register' });
    }
    vi.restoreAllMocks();
  });

  it('refuses a malformed phone or purpose with 400, before any dispatch', async () => {
    const seen = spyDispatcher(app);
    for (const body of [
      { phone: 'abc', purpose: 'register' },
      { phone: freshPhone(), purpose: 'x' },
      { phone: freshPhone(), purpose: 'register', extra: 1 },
    ]) {
      const reply = await call('a', '/portal/auth/start', { body });
      expect(reply.status, reply.text).toBe(400);
    }
    expect(seen).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it('is a 404 PORTAL_UNAVAILABLE without the plan, while disabled and while suspended', async () => {
    const phones = [alice.phone, freshPhone()];
    for (const phone of phones) {
      const noPlan = await startCall('c', phone);
      expect(noPlan.status, noPlan.text).toBe(404);
      expect(problem(noPlan).code).toBe('PORTAL_UNAVAILABLE');
    }
    await setPortal(false);
    try {
      for (const phone of phones) {
        const off = await startCall('a', phone);
        expect(off.status).toBe(404);
        expect(problem(off).code).toBe('PORTAL_UNAVAILABLE');
      }
    } finally {
      await setPortal(true);
    }
    await setTenantStatus(f.ta, 'suspended');
    try {
      for (const phone of phones) expect((await startCall('a', phone)).status).toBe(404);
    } finally {
      await setTenantStatus(f.ta, 'active');
    }
  });

  it('refuses a request without an Origin with 403', async () => {
    const reply = await call('a', '/portal/auth/start', {
      body: { phone: freshPhone(), purpose: 'register' },
      headers: { origin: undefined, 'sec-fetch-site': undefined },
    });
    expect(reply.status, reply.text).toBe(403);
  });
});

describe('auth/verify', () => {
  it('turns the code into one ticket: code consumed, ticket stored as a digest, audit without the code', async () => {
    const phone = freshPhone();
    const id = await issue(f.ta, phone, '135790');
    const reply = await verify('a', phone, '135790');
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const body = portalAuthVerifyResponseSchema.parse(JSON.parse(reply.text));
    expect(body.purpose).toBe('register');
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect((await codeRow(f.ta, id)).consumed_at).not.toBeNull();
    const stored = await tickets(f.ta, id);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.token_digest.equals(digestSecretToken(body.ticket))).toBe(true);
    const audit = await auditRows(f.ta, 'portal.proof_consumed', id);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.after).toEqual({ purpose: 'register', source: 'remote' });
    for (const secret of ['135790', body.ticket, e164Of(phone), phone])
      expect(audit[0]!.text).not.toContain(secret);
    // The same code cannot be used twice.
    const again = await verify('a', phone, '135790');
    expect(again.status).toBe(400);
    expect(problem(again).code).toBe('PORTAL_PROOF_INVALID');
  });

  it('counts wrong codes, invalidates the code on the 5th and then refuses the right one', async () => {
    const phone = freshPhone();
    const id = await issue(f.ta, phone, '246801');
    for (let n = 1; n <= 5; n++) {
      const reply = await verify('a', phone, '000000');
      expect(reply.status, reply.text).toBe(400);
      expect(problem(reply).code).toBe('PORTAL_PROOF_INVALID');
      const row = await codeRow(f.ta, id);
      expect(row.failed_count).toBe(n);
      expect(row.invalidated_at === null).toBe(n < 5);
    }
    const audit = await auditRows(f.ta, 'portal.proof_invalidated', id);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.after).toEqual({ purpose: 'register', source: 'remote' });
    const right = await verify('a', phone, '246801');
    expect(right.status).toBe(400);
    expect(problem(right).code).toBe('PORTAL_PROOF_INVALID');
    expect((await codeRow(f.ta, id)).consumed_at).toBeNull();
    expect(await tickets(f.ta, id)).toHaveLength(0);
  });

  it('gives a refusal with no live code the same transaction write shape as a wrong code (no commit-time oracle)', async () => {
    const livePhone = freshPhone();
    const id = await issue(f.ta, livePhone, '135791');
    const shapeOf = async (phone: string, purpose = 'register') => {
      txSpy.txs.length = 0;
      const reply = await verify('a', phone, '000000', purpose);
      expect(reply.status, reply.text).toBe(400);
      expect(problem(reply).code).toBe('PORTAL_PROOF_INVALID');
      return txSpy.txs
        .filter((t) => t.tenantId === f.ta)
        .map((t) => ({ xid: t.xidAssigned, wal: t.walWritten }));
    };
    const wrong = await shapeOf(livePhone); // live code, wrong code: counter UPDATE
    const never = await shapeOf(freshPhone()); // nothing issued
    const otherPurpose = await shapeOf(livePhone, 'reset'); // phone known, no live code of the purpose
    expect(wrong.at(-1)).toEqual({ xid: true, wal: true });
    for (const shape of [wrong, never, otherPurpose]) {
      expect(shape.at(-1)).toEqual({ xid: true, wal: true }); // the verify transaction itself
    }
    expect(never).toEqual(wrong);
    expect(otherPurpose).toEqual(wrong);
    // The sentinel write is not a failure counter: only the wrong attempt on the live code counted.
    expect((await codeRow(f.ta, id)).failed_count).toBe(1);
  });

  it('answers expired, consumed, wrong-purpose, invalidated, never-issued and other-tenant codes alike', async () => {
    const replies: Reply[] = [];
    const expiredPhone = freshPhone();
    await issueShortLived(expiredPhone, '111222');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    replies.push(await verify('a', expiredPhone, '111222'));

    const usedPhone = freshPhone();
    await issue(f.ta, usedPhone, '222333');
    expect((await verify('a', usedPhone, '222333')).status).toBe(200);
    replies.push(await verify('a', usedPhone, '222333'));

    const purposePhone = freshPhone();
    await issue(f.ta, purposePhone, '333444');
    replies.push(await verify('a', purposePhone, '333444', 'reset'));

    const replacedPhone = freshPhone();
    await issue(f.ta, replacedPhone, '444555');
    await issue(f.ta, replacedPhone, '555666'); // the first code is invalidated by the second
    replies.push(await verify('a', replacedPhone, '444555'));

    replies.push(await verify('a', freshPhone(), '666777'));

    const foreignPhone = freshPhone();
    await issue(f.ta, foreignPhone, '777888');
    replies.push(await verify('b', foreignPhone, '777888'));

    for (const reply of replies) {
      expect(reply.status, reply.text).toBe(400);
      expect(problem(reply).code).toBe('PORTAL_PROOF_INVALID');
    }
    expect(new Set(replies.map(bodyOf)).size).toBe(1);
  });

  it('accepts the counter code while a remote code of the same phone is live', async () => {
    const phone = freshPhone();
    const remote = await issue(f.ta, phone, '121212', { source: 'remote' });
    const counter = await issue(f.ta, phone, '343434', { source: 'counter' });
    const reply = await verify('a', phone, '343434');
    expect(reply.status, reply.text).toBe(200);
    expect((await codeRow(f.ta, counter)).consumed_at).not.toBeNull();
    expect((await codeRow(f.ta, remote)).consumed_at).toBeNull();
    expect(await tickets(f.ta, counter)).toHaveLength(1);
    expect(await tickets(f.ta, remote)).toHaveLength(0);
    // The remote code is still good for its own sender.
    expect((await verify('a', phone, '121212')).status).toBe(200);
  });

  it('lets exactly one of two concurrent verifies of one code through', async () => {
    const phone = freshPhone();
    const id = await issue(f.ta, phone, '565656');
    const replies = await Promise.all([verify('a', phone, '565656'), verify('a', phone, '565656')]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await tickets(f.ta, id)).toHaveLength(1);
    expect((await codeRow(f.ta, id)).failed_count).toBe(0);
  });

  it('is a 400 for a malformed phone or code and a 404 while the portal is unavailable', async () => {
    for (const body of [
      { phone: 'abc', purpose: 'register', code: '123456' },
      { phone: freshPhone(), purpose: 'register', code: '12345' },
      { phone: freshPhone(), purpose: 'other', code: '123456' },
    ]) {
      expect((await call('a', '/portal/auth/verify', { body })).status).toBe(400);
    }
    const off = await verify('c', freshPhone(), '123456');
    expect(off.status).toBe(404);
    expect(problem(off).code).toBe('PORTAL_UNAVAILABLE');
  });

  it('limits 10 verifies per phone and 20 per IP, answering 429 with Retry-After', async () => {
    const phone = freshPhone();
    for (let n = 0; n < 10; n++) expect((await verify('a', phone, '000000')).status).toBe(400);
    const byPhone = await verify('a', phone, '000000');
    expect(byPhone.status, byPhone.text).toBe(429);
    expect(Number(byPhone.headers['retry-after'])).toBeGreaterThan(0);
    expect(problem(byPhone).code).toBe('RATE_LIMITED');

    const ip = '203.0.113.77';
    for (let n = 0; n < 20; n++)
      expect((await verify('a', freshPhone(), '000000', 'register', ip)).status).toBe(400);
    const byIp = await verify('a', freshPhone(), '000000', 'register', ip);
    expect(byIp.status, byIp.text).toBe(429);
    expect(Number(byIp.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('issueCode', () => {
  it('invalidates the previous live code of (phone, purpose, source) and stores no plaintext', async () => {
    const phone = freshPhone();
    const first = await issue(f.ta, phone, '987654');
    const second = await issue(f.ta, phone, '876543');
    expect((await codeRow(f.ta, first)).invalidated_at).not.toBeNull();
    expect((await codeRow(f.ta, second)).invalidated_at).toBeNull();
    const rows = await withTenant(f.ta, async (tx) => {
      const { rows: found } = await tx.execute<Record<string, unknown>>(
        sql`SELECT phone_enc, code_digest, lookup_uid FROM customer_verification_codes
          WHERE id IN (${first}::uuid, ${second}::uuid)`,
      );
      return found;
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      for (const column of [row.phone_enc, row.code_digest] as Buffer[]) {
        for (const plain of [e164Of(phone), phone, '987654', '876543'])
          expect(column.includes(Buffer.from(plain))).toBe(false);
      }
    }
    // The second code verifies; the first never does.
    expect((await verify('a', phone, '987654')).status).toBe(400);
    expect((await verify('a', phone, '876543')).status).toBe(200);
  });
});

// Last on purpose: closing a second Nest app runs DatabaseLifecycle, which closes the shared spa_app
// pool, so any test after this one would fail with "the database pool has been closed".
describe('auth/start and auth/verify while Redis is down', () => {
  it('is a 503 for a known and an unknown phone alike', async () => {
    const proxy = await startRedisFaultProxy();
    const broken = await start({ redis: { ...config.redis, host: '127.0.0.1', port: proxy.port } });
    try {
      const outage = proxy.outage(3000);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const replies = [
        await call('a', '/portal/auth/start', {
          at: broken.port,
          body: { phone: alice.phone, purpose: 'register' },
        }),
        await call('a', '/portal/auth/start', {
          at: broken.port,
          body: { phone: freshPhone(), purpose: 'register' },
        }),
        await call('a', '/portal/auth/verify', {
          at: broken.port,
          body: { phone: freshPhone(), purpose: 'register', code: '123456' },
        }),
      ];
      await outage;
      for (const reply of replies) {
        expect(reply.status, reply.text).toBe(503);
        expect(problem(reply).code).toBe('RATE_LIMIT_UNAVAILABLE');
      }
      expect(bodyOf(replies[0]!)).toBe(bodyOf(replies[1]!));
    } finally {
      await broken.server.close();
      await proxy.close();
    }
  });
});
