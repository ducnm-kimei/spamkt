// S13-07a: customer portal auth/change-password over real HTTP + database (CLAUDE.md invariants 1,
// 7, 8). Synthetic phones and passwords only.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  PORTAL_SESSION_COOKIE,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { ARGON2_SLOTS, LoginBusyError } from '../../src/modules/auth/login.service.js';
import { CustomerAuthService } from '../../src/modules/portal/auth/customer-auth.service.js';
import { PortalAuthLimiterError } from '../../src/modules/portal/auth/portal-auth-limiter.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import { config } from '../support/session-http.js';
import { seedAccount, seedSession, type SeededAccount } from './portal-account.fixture.js';
import { portalWorld } from './portal.fixture.js';

type World = Awaited<ReturnType<typeof portalWorld>>;
type Server = Awaited<ReturnType<typeof createApp>>;
const HOST = { a: 'change-a.spa.localhost', b: 'change-b.spa.localhost' };
const OLD = 'Correct-horse-9';
const NEW = 'Brand-new-pass-7';
let f: World;
let app: Server;
let port = 0;
let ipSeq = 0;
let phoneSeq = 0;
let crypto: CryptoService;

const freshIp = () => `198.51.100.${(ipSeq++ % 250) + 1}`;
const freshPhone = () => `0938${String(phoneSeq++).padStart(6, '0')}`;
const call = (
  host: keyof typeof HOST,
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; ip?: string } = {},
) =>
  send(port, method, `${HOST[host]}:${port}`, path, {
    headers: {
      'x-forwarded-for': opts.ip ?? freshIp(),
      ...(opts.cookie === undefined ? {} : { cookie: `${PORTAL_SESSION_COOKIE}=${opts.cookie}` }),
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
const change = (
  cookie: string | undefined,
  body: unknown,
  opts: { host?: keyof typeof HOST; ip?: string } = {},
) =>
  call(opts.host ?? 'a', 'POST', '/portal/auth/change-password', {
    body,
    ...(cookie === undefined ? {} : { cookie }),
    ...(opts.ip === undefined ? {} : { ip: opts.ip }),
  });
const login = (phone: string, password: string) =>
  call('a', 'POST', '/portal/auth/login', { body: { phone, password } });
const me = (cookie: string) => call('a', 'GET', '/portal/me', { cookie });
const problem = (reply: Reply) => JSON.parse(reply.text) as { code: string };
const setPortal = async (actor: 'owner' | 'ownerB', enabled: boolean) => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
  const reply = await f.call(actor, 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    enabled,
  });
  expect(reply.status, reply.text).toBe(200);
};
const credential = (a: SeededAccount) =>
  withTenant(a.tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      password_hash: string;
      failed_count: number;
      locked_until: Date | null;
      lockout_level: number;
    }>(sql`SELECT password_hash, failed_count, locked_until, lockout_level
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
const fresh = (tenantId = f.ta) =>
  seedAccount(crypto, tenantId, { phone: freshPhone(), password: OLD });
const body = (currentPassword = OLD, newPassword = NEW) => ({ currentPassword, newPassword });

beforeAll(async () => {
  f = await portalWorld();
  await setPortal('owner', true);
  await setPortal('ownerB', true);
  const hosts = { [HOST.a]: f.ta, [HOST.b]: f.tb } as Record<string, string>;
  app = await createApp({ ...config, trustProxy: ['loopback'] }, createLogger('silent'), [], {
    tenantResolver: {
      resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? f.ta,
    },
  });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
  crypto = f.app.get(CryptoService, { strict: false });
});
afterAll(async () => {
  await app?.close();
  await f?.close();
});

describe('auth/change-password', () => {
  it('changes the password, keeps this session, revokes the others and audits', async () => {
    const a = await fresh();
    const current = await seedSession(f.ta, a.accountId);
    const s1 = await seedSession(f.ta, a.accountId);
    const s2 = await seedSession(f.ta, a.accountId);
    const before = await credential(a);
    const reply = await change(current.token, body());
    expect(reply.status, reply.text).toBe(204);
    expect(reply.headers['set-cookie']).toBeUndefined();
    const after = await credential(a);
    expect(after.password_hash).not.toBe(before.password_hash);
    expect(after.failed_count).toBe(0);
    expect((await login(a.phone, OLD)).status).toBe(401);
    expect((await login(a.phone, NEW)).status).toBe(204);
    expect((await me(current.token)).status).toBe(200);
    for (const s of [s1, s2]) expect((await me(s.token)).status).toBe(401);
    const rows = await sessions(a);
    expect(rows.filter((r) => r.revoke_reason === 'password_reset')).toHaveLength(2);
    const changed = await audits(a, 'portal.password_changed');
    expect(changed).toHaveLength(1);
    const revoked = await audits(a, 'portal.sessions_revoked');
    expect(revoked).toHaveLength(1);
    expect(revoked[0]!.after).toMatchObject({ reason: 'password_reset', count: 2 });
    for (const row of [...changed, ...revoked])
      for (const secret of [NEW, OLD, a.phone, after.password_hash])
        expect(row.text).not.toContain(secret);
  });

  it('writes no sessions_revoked row when this is the only session', async () => {
    const a = await fresh();
    const only = await seedSession(f.ta, a.accountId);
    expect((await change(only.token, body())).status).toBe(204);
    expect(await audits(a, 'portal.sessions_revoked')).toHaveLength(0);
    expect(await audits(a, 'portal.password_changed')).toHaveLength(1);
    expect((await me(only.token)).status).toBe(200);
  });

  it('refuses a wrong current password with 400, counts it and touches nothing else', async () => {
    const a = await fresh();
    const s = await seedSession(f.ta, a.accountId);
    const other = await seedSession(f.ta, a.accountId);
    const before = await credential(a);
    const reply = await change(s.token, body('Wrong-password-1'));
    expect(reply.status, reply.text).toBe(400);
    expect(problem(reply).code).toBe('PORTAL_CURRENT_PASSWORD_INVALID');
    const after = await credential(a);
    expect(after.password_hash).toBe(before.password_hash);
    expect(after.failed_count).toBe(1);
    expect((await me(s.token)).status).toBe(200);
    expect((await me(other.token)).status).toBe(200);
    expect(await audits(a, 'portal.password_changed')).toHaveLength(0);
  });

  it('keeps refusing the right current password once the account is locked', async () => {
    const a = await fresh();
    const s = await seedSession(f.ta, a.accountId);
    for (let i = 0; i < config.auth!.lockout.failureThreshold; i++)
      expect((await change(s.token, body('Wrong-password-1'))).status).toBe(400);
    const locked = await credential(a);
    expect(locked.locked_until).not.toBeNull();
    const reply = await change(s.token, body());
    expect(reply.status, reply.text).toBe(400);
    expect(problem(reply).code).toBe('PORTAL_CURRENT_PASSWORD_INVALID');
    const after = await credential(a);
    expect([after.failed_count, after.lockout_level, after.password_hash]).toEqual([
      locked.failed_count,
      locked.lockout_level,
      locked.password_hash,
    ]);
  });

  it('refuses a weak new password, an extra key and a missing current password as BAD_REQUEST', async () => {
    const a = await fresh();
    const s = await seedSession(f.ta, a.accountId);
    for (const bad of [
      body(OLD, 'short'),
      { ...body(), accountId: a.accountId },
      { newPassword: NEW },
    ]) {
      const reply = await change(s.token, bad);
      expect(reply.status, reply.text).toBe(400);
      expect(problem(reply).code).toBe('BAD_REQUEST');
    }
    expect((await credential(a)).failed_count).toBe(0);
  });

  it('needs a live session of this tenant: no cookie, revoked cookie, other tenant host are 401', async () => {
    const a = await fresh();
    const s = await seedSession(f.ta, a.accountId);
    expect((await change(undefined, body())).status).toBe(401);
    expect((await change(s.token, body(), { host: 'b' })).status).toBe(401);
    const gone = await seedSession(f.ta, a.accountId);
    expect((await call('a', 'POST', '/portal/auth/logout', { cookie: gone.token })).status).toBe(
      204,
    );
    expect((await change(gone.token, body())).status).toBe(401);
    expect((await login(a.phone, OLD)).status).toBe(204);
  });

  it("leaves another customer's account and sessions of the same tenant alone", async () => {
    const a = await fresh();
    const b = await fresh();
    const sa = await seedSession(f.ta, a.accountId);
    const sb = await seedSession(f.ta, b.accountId);
    const before = await credential(b);
    expect((await change(sa.token, body())).status).toBe(204);
    expect((await me(sb.token)).status).toBe(200);
    expect((await credential(b)).password_hash).toBe(before.password_hash);
    expect((await login(b.phone, OLD)).status).toBe(204);
  });

  it('limits per IP: the 21st is a 429 with Retry-After; no IP is a 503', async () => {
    const a = await fresh();
    const s = await seedSession(f.ta, a.accountId);
    const ip = freshIp();
    for (let i = 0; i < 20; i++)
      expect((await change(s.token, body('Wrong-password-1'), { ip })).status).toBe(400);
    const refused = await change(s.token, body('Wrong-password-1'), { ip });
    expect(refused.status).toBe(429);
    expect(problem(refused).code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    const service = f.app.get(CustomerAuthService, { strict: false });
    await expect(
      service.changePassword(
        {
          tenantId: f.ta,
          sessionId: s.sessionId,
          accountId: a.accountId,
          customerId: a.customerId,
        },
        undefined,
        body(),
      ),
    ).rejects.toBeInstanceOf(PortalAuthLimiterError);
  });

  it('is a 503 when no argon2 slot is free and changes nothing', async () => {
    const a = await fresh();
    const s = await seedSession(f.ta, a.accountId);
    const before = await credential(a);
    const spy = vi.spyOn(ARGON2_SLOTS, 'acquire').mockRejectedValueOnce(new LoginBusyError());
    try {
      const busy = await change(s.token, body());
      expect(busy.status).toBe(503);
      expect(problem(busy).code).toBe('RATE_LIMIT_UNAVAILABLE');
    } finally {
      spy.mockRestore();
    }
    expect(await credential(a)).toEqual(before);
    expect((await change(s.token, body())).status).toBe(204);
  });

  it('is a 404 PORTAL_UNAVAILABLE while the portal is disabled', async () => {
    const a = await fresh();
    const s = await seedSession(f.ta, a.accountId);
    await setPortal('owner', false);
    try {
      const reply = await change(s.token, body());
      expect(reply.status).toBe(404);
      expect(problem(reply).code).toBe('PORTAL_UNAVAILABLE');
    } finally {
      await setPortal('owner', true);
    }
    expect((await login(a.phone, OLD)).status).toBe(204);
  });
});
