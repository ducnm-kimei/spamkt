// S11-03d: customer portal auth/reset over real HTTP + database (CLAUDE.md invariants 1, 7, 8).
// Tickets come from issueCode + the real /auth/verify. Synthetic phones, codes and passwords only.
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  PORTAL_SESSION_COOKIE,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { ARGON2_SLOTS, LoginBusyError } from '../../src/modules/auth/login.service.js';
import { applyMerge } from '../../src/modules/customer/customer-merge.repository.js';
import { phoneBlindIndex } from '../../src/modules/customer/customer-write.service.js';
import {
  customerProofKey,
  digestSecretToken,
} from '../../src/modules/portal/auth/customer-proof-crypto.js';
import { issueCode } from '../../src/modules/portal/auth/customer-proof.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';
import { config } from '../support/session-http.js';
import { seedAccount, seedSession, type SeededAccount } from './portal-account.fixture.js';
import { portalWorld } from './portal.fixture.js';

type World = Awaited<ReturnType<typeof portalWorld>>;
type Server = Awaited<ReturnType<typeof createApp>>;
const HOST = { a: 'reset-a.spa.localhost', b: 'reset-b.spa.localhost' };
const KEY = customerProofKey(config.auth!.jwtSecret);
const OLD = 'Correct-horse-9';
const NEW = 'Brand-new-pass-7';
let f: World;
let app: Server;
let port = 0;
let ipSeq = 0;
let phoneSeq = 0;
let crypto: CryptoService;

const freshIp = () => `203.0.113.${(ipSeq++ % 250) + 1}`;
const freshPhone = () => `0937${String(phoneSeq++).padStart(6, '0')}`;
const start = async (override: Partial<typeof config> = {}) => {
  const hosts = { [HOST.a]: f.ta, [HOST.b]: f.tb } as Record<string, string>;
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
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; ip?: string; at?: number } = {},
) =>
  send(opts.at ?? port, method, `${HOST[host]}:${opts.at ?? port}`, path, {
    headers: {
      'x-forwarded-for': opts.ip ?? freshIp(),
      ...(opts.cookie === undefined ? {} : { cookie: `${PORTAL_SESSION_COOKIE}=${opts.cookie}` }),
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
const reset = (host: keyof typeof HOST, ticket: string, password: string, ip?: string) =>
  call(host, 'POST', '/portal/auth/reset', { body: { ticket, password }, ...(ip ? { ip } : {}) });
const login = (phone: string, password: string) =>
  call('a', 'POST', '/portal/auth/login', { body: { phone, password } });
const me = (cookie: string) => call('a', 'GET', '/portal/me', { cookie });
const problem = (reply: Reply) => JSON.parse(reply.text) as { code: string };
const bodyOf = (reply: Reply) => reply.text.replace(/"requestId":"[^"]*"/, '');
const setPortal = async (actor: 'owner' | 'ownerB') => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
  const reply = await f.call(actor, 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    enabled: true,
  });
  expect(reply.status, reply.text).toBe(200);
};

/** A live reset code of the account (remote, or counter for a second pending one). */
const issueReset = (
  a: SeededAccount,
  code: string,
  source: 'remote' | 'counter' = 'remote',
): Promise<string> =>
  withTenant(a.tenantId, (tx) =>
    issueCode(tx, crypto, KEY, {
      tenantId: a.tenantId,
      phoneE164: new Sensitive(a.phone),
      purpose: 'reset',
      source,
      code,
      customerAccountId: a.accountId,
      ...(source === 'counter'
        ? { issuedBy: f.actors.owner.userId, customerId: a.customerId }
        : { senderChannelAccountId: f.acctOk, lookupUid: 'synthetic-uid' }),
    }),
  );
/** A real ticket: a reset code exchanged through /auth/verify. */
async function ticketFor(a: SeededAccount): Promise<string> {
  const code = String(100000 + (phoneSeq++ % 899999));
  await issueReset(a, code);
  const reply = await call('a', 'POST', '/portal/auth/verify', {
    body: { phone: a.phone, purpose: 'reset', code },
  });
  expect(reply.status, reply.text).toBe(200);
  return (JSON.parse(reply.text) as { ticket: string }).ticket;
}
/** A consumed code with a ticket of the given purpose that expires in one second. */
async function shortTicket(a: SeededAccount): Promise<string> {
  const codeId = await issueReset(a, '654321', 'counter');
  const token = randomBytes(32).toString('base64url');
  await withTenant(a.tenantId, async (tx) => {
    const bidx = await phoneBlindIndex(crypto, tx, a.tenantId, a.phone);
    await tx.execute(sql`UPDATE customer_verification_codes SET consumed_at = now()
      WHERE id = ${codeId}::uuid`);
    await tx.execute(sql`INSERT INTO customer_verification_tickets
      (id, tenant_id, verification_code_id, purpose, phone_bidx, token_digest, expires_at)
      VALUES (${uuidv7()}::uuid, ${a.tenantId}::uuid, ${codeId}::uuid, 'reset', ${bidx},
        ${digestSecretToken(token)}, now() + interval '1 second')`);
  });
  return token;
}
const credential = (a: SeededAccount) =>
  withTenant(a.tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      password_hash: string;
      password_changed_at: Date;
      failed_count: number;
      locked_until: Date | null;
      lockout_level: number;
    }>(sql`SELECT password_hash, password_changed_at, failed_count, locked_until, lockout_level
      FROM customer_credentials WHERE customer_account_id = ${a.accountId}::uuid`);
    return rows[0]!;
  });
const sessions = (a: SeededAccount) =>
  withTenant(a.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ revoked_at: Date | null; revoke_reason: string | null }>(
      sql`SELECT revoked_at, revoke_reason FROM customer_sessions
        WHERE customer_account_id = ${a.accountId}::uuid ORDER BY id`,
    );
    return rows;
  });
const audits = (a: SeededAccount, action: string) =>
  withTenant(a.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ after: Record<string, unknown> | null; text: string }>(
      sql`SELECT after, audit_logs::text AS text FROM audit_logs
        WHERE action = ${action} AND object_id = ${a.accountId}::uuid`,
    );
    return rows;
  });
const ticketRows = (a: SeededAccount) =>
  withTenant(a.tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      consumed_at: Date | null;
      invalidated_at: Date | null;
      purpose: string;
    }>(sql`SELECT t.consumed_at, t.invalidated_at, t.purpose
      FROM customer_verification_tickets t JOIN customer_verification_codes c
        ON (c.tenant_id, c.id) = (t.tenant_id, t.verification_code_id)
      WHERE c.customer_account_id = ${a.accountId}::uuid`);
    return rows;
  });
const fresh = async (tenantId = f.ta) =>
  seedAccount(crypto, tenantId, { phone: freshPhone(), password: OLD });

beforeAll(async () => {
  f = await portalWorld();
  await setPortal('owner');
  await setPortal('ownerB');
  ({ server: app, port } = await start());
  crypto = f.app.get(CryptoService, { strict: false });
});
afterAll(async () => {
  await app?.close();
  await f?.close();
});

describe('auth/reset', () => {
  it('sets the password, revokes every session, issues none and audits', async () => {
    const a = await fresh();
    const s1 = await seedSession(f.ta, a.accountId);
    const s2 = await seedSession(f.ta, a.accountId);
    const before = await credential(a);
    const ticket = await ticketFor(a);
    const reply = await reset('a', ticket, NEW);
    expect(reply.status, reply.text).toBe(204);
    expect(reply.headers['set-cookie']).toBeUndefined();
    const after = await credential(a);
    expect(after.password_hash).not.toBe(before.password_hash);
    expect(after.password_changed_at).not.toBe(before.password_changed_at);
    expect(new Date(after.password_changed_at).getTime()).toBeGreaterThanOrEqual(
      new Date(before.password_changed_at).getTime(),
    );
    expect(after.failed_count).toBe(0);
    const rows = await sessions(a);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.revoke_reason).toBe('password_reset');
    for (const s of [s1, s2]) expect((await me(s.token)).status).toBe(401);
    expect((await login(a.phone, OLD)).status).toBe(401);
    expect((await login(a.phone, NEW)).status).toBe(204);
    expect(await audits(a, 'portal.password_reset')).toHaveLength(1);
    const revoked = await audits(a, 'portal.sessions_revoked');
    expect(revoked).toHaveLength(1);
    expect(revoked[0]!.after).toMatchObject({ reason: 'password_reset', count: 2 });
    for (const row of [...revoked, ...(await audits(a, 'portal.password_reset'))])
      for (const secret of [ticket, NEW, OLD, a.phone, after.password_hash])
        expect(row.text).not.toContain(secret);
  });

  it('clears a lockout, so the new password logs in at once', async () => {
    const a = await fresh();
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`UPDATE customer_credentials
        SET failed_count = 5, locked_until = now() + interval '1 hour', lockout_level = 2
        WHERE customer_account_id = ${a.accountId}::uuid`),
    );
    expect((await login(a.phone, OLD)).status).toBe(401);
    const reply = await reset('a', await ticketFor(a), NEW);
    expect(reply.status, reply.text).toBe(204);
    const row = await credential(a);
    expect([row.failed_count, row.locked_until, row.lockout_level]).toEqual([0, null, 0]);
    expect((await login(a.phone, NEW)).status).toBe(204);
  });

  it('lets exactly one of two concurrent resets with one ticket win', async () => {
    const a = await fresh();
    const ticket = await ticketFor(a);
    const [one, two] = await Promise.all([
      reset('a', ticket, 'First-winner-pass-1'),
      reset('a', ticket, 'Second-winner-pass-2'),
    ]);
    const statuses = [one.status, two.status].sort();
    expect(statuses).toEqual([204, 400]);
    const loser = one.status === 400 ? one : two;
    expect(problem(loser).code).toBe('PORTAL_PROOF_INVALID');
    const winner = one.status === 204 ? 'First-winner-pass-1' : 'Second-winner-pass-2';
    expect((await login(a.phone, winner)).status).toBe(204);
    expect((await ticketRows(a)).filter((t) => t.consumed_at !== null)).toHaveLength(1);
  });

  it('refuses a register ticket, a replay, an expired, an unknown and a foreign-tenant ticket alike', async () => {
    const a = await fresh();
    const registerCode = '246810';
    await withTenant(a.tenantId, (tx) =>
      issueCode(tx, crypto, KEY, {
        tenantId: a.tenantId,
        phoneE164: new Sensitive(a.phone),
        purpose: 'register',
        source: 'remote',
        code: registerCode,
        senderChannelAccountId: f.acctOk,
        lookupUid: 'synthetic-uid',
      }),
    );
    const registerTicket = (
      JSON.parse(
        (
          await call('a', 'POST', '/portal/auth/verify', {
            body: { phone: a.phone, purpose: 'register', code: registerCode },
          })
        ).text,
      ) as { ticket: string }
    ).ticket;
    const used = await ticketFor(a);
    expect((await reset('a', used, NEW)).status).toBe(204);
    const soon = await shortTicket(a);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const foreign = await ticketFor(await fresh());
    const replies = [
      await reset('a', registerTicket, NEW),
      await reset('a', used, NEW),
      await reset('a', soon, NEW),
      await reset('a', randomBytes(32).toString('base64url'), NEW),
      await reset('b', foreign, NEW),
    ];
    for (const reply of replies) {
      expect(reply.status, reply.text).toBe(400);
      expect(problem(reply).code).toBe('PORTAL_PROOF_INVALID');
    }
    expect(new Set(replies.map(bodyOf)).size).toBe(1);
  });

  it('refuses a weak password as BAD_REQUEST before touching the ticket', async () => {
    const a = await fresh();
    const ticket = await ticketFor(a);
    const reply = await reset('a', ticket, 'abc12');
    expect(reply.status).toBe(400);
    expect(problem(reply).code).toBe('BAD_REQUEST');
    expect((await ticketRows(a)).every((t) => t.consumed_at === null)).toBe(true);
    expect((await reset('a', ticket, NEW)).status).toBe(204);
  });

  it('invalidates another pending reset code and ticket of the same phone', async () => {
    const a = await fresh();
    const ticket = await ticketFor(a);
    const otherCode = await issueReset(a, '135790', 'counter');
    expect((await reset('a', ticket, NEW)).status).toBe(204);
    const row = await withTenant(a.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ invalidated_at: Date | null; consumed_at: Date | null }>(
        sql`SELECT invalidated_at, consumed_at FROM customer_verification_codes
          WHERE id = ${otherCode}::uuid`,
      );
      return rows[0]!;
    });
    expect(row.invalidated_at).not.toBeNull();
    expect(row.consumed_at).toBeNull();
  });

  it("leaves another customer's session of the same tenant alone", async () => {
    const a = await fresh();
    const b = await fresh();
    const sb = await seedSession(f.ta, b.accountId);
    expect((await reset('a', await ticketFor(a), NEW)).status).toBe(204);
    expect((await me(sb.token)).status).toBe(200);
    expect((await sessions(b))[0]!.revoked_at).toBeNull();
  });

  it('hashes under an argon2 slot: no free slot is a 503 and the ticket stays usable', async () => {
    const a = await fresh();
    const ticket = await ticketFor(a);
    const spy = vi.spyOn(ARGON2_SLOTS, 'acquire').mockRejectedValueOnce(new LoginBusyError());
    try {
      const busy = await reset('a', ticket, NEW);
      expect(busy.status).toBe(503);
      expect(problem(busy).code).toBe('RATE_LIMIT_UNAVAILABLE');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect((await reset('a', ticket, NEW)).status).toBe(204);
  });

  it('does not let junk tickets from many IPs drain the tenant limit for a real reset', async () => {
    for (let i = 0; i < 65; i++) {
      const junk = await reset('a', randomBytes(32).toString('base64url'), NEW, freshIp());
      expect(junk.status).toBe(400);
      expect(problem(junk).code).toBe('PORTAL_PROOF_INVALID');
    }
    const a = await fresh();
    const ticket = await ticketFor(a);
    expect((await reset('a', ticket, NEW, freshIp())).status).toBe(204);
  });

  it('limits resets per IP: the 21st is a 429 with Retry-After', async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i++)
      expect((await reset('a', randomBytes(32).toString('base64url'), NEW, ip)).status).toBe(400);
    const refused = await reset('a', randomBytes(32).toString('base64url'), NEW, ip);
    expect(refused.status).toBe(429);
    expect(problem(refused).code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });
});

describe('customer merge', () => {
  it('ends the merged customer sessions: the old cookie is a 401, the other customer is untouched', async () => {
    const x = await fresh();
    const other = await fresh();
    const keptId = uuidv7();
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${keptId}::uuid, ${f.ta}::uuid, 'manual', 'Kept Customer')`),
    );
    const sx = await seedSession(f.ta, x.accountId);
    const so = await seedSession(f.ta, other.accountId);
    expect((await me(sx.token)).status).toBe(200);
    const result = await withTenant(f.ta, (tx) =>
      applyMerge(tx, { keptId, mergedId: x.customerId, actor: { kind: 'system' } }),
    );
    expect(result.revokedSessions).toBe(1);
    expect((await sessions(x))[0]!.revoke_reason).toBe('merged');
    expect((await me(sx.token)).status).toBe(401);
    expect((await me(so.token)).status).toBe(200);
    expect((await audits(x, 'portal.sessions_revoked'))[0]!.after).toMatchObject({
      reason: 'merged',
      count: 1,
    });
  });
});

// Last on purpose: closing a second Nest app closes the shared spa_app pool.
describe('auth/reset while Redis is down', () => {
  it('is a 503', async () => {
    const proxy = await startRedisFaultProxy();
    const broken = await start({ redis: { ...config.redis, host: '127.0.0.1', port: proxy.port } });
    try {
      const outage = proxy.outage(3000);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const reply = await call('a', 'POST', '/portal/auth/reset', {
        at: broken.port,
        body: { ticket: randomBytes(32).toString('base64url'), password: NEW },
      });
      await outage;
      expect(reply.status, reply.text).toBe(503);
      expect(problem(reply).code).toBe('RATE_LIMIT_UNAVAILABLE');
    } finally {
      await broken.server.close();
      await proxy.close();
    }
  });
});
