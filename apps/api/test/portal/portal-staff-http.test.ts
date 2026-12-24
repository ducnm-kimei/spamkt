// S11-06a: staff counter code, session revoke and app status over real HTTP + database (CLAUDE.md
// invariants 1, 2, 7, 8). Synthetic phones, codes and passwords only; a code and a full phone never
// reach a log, an audit field, an outbox payload or a problem body.
import {
  maskPhone,
  PORTAL_SESSION_COOKIE,
  portalStaffCodeSchema,
  portalStaffRevokeSchema,
  portalStaffStatusSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import { codeOf, json } from '../support/session-http.js';
import { PHONE_B, PHONE_SALE, problemOf } from '../customer/customer-profile-fixture.js';
import { seedAccount, seedSession } from './portal-account.fixture.js';
import {
  portalStaffWorld,
  TERMS,
  type PortalStaffWorld,
  type StaffActor,
} from './portal-staff.fixture.js';

let w: PortalStaffWorld;
let phoneSeq = 0;
const PASS = 'Correct-horse-9';
const freshPhone = () => `+84913${String(100000 + (phoneSeq++ % 899999))}`;
const problem = (reply: Reply) => JSON.parse(reply.text) as { code: string };
const retryAfterOf = (reply: Reply) => {
  const value = reply.headers['retry-after'];
  expect(typeof value).toBe('string');
  const seconds = Number(value);
  expect(Number.isInteger(seconds) && seconds >= 1).toBe(true);
  return seconds;
};
const portalCall = (method: string, path: string, opts: { body?: unknown; cookie?: string } = {}) =>
  send(w.world.server.port, method, `${w.host}:${w.world.server.port}`, path, {
    headers: {
      ...(opts.cookie === undefined ? {} : { cookie: `${PORTAL_SESSION_COOKIE}=${opts.cookie}` }),
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
const countCustomers = () =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM customers`);
    return rows[0]!.n;
  });
const sessionsOfCustomer = (customerId: string) =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT s.id FROM customer_sessions s
      JOIN customer_accounts a ON a.tenant_id = s.tenant_id AND a.id = s.customer_account_id
      WHERE a.customer_id = ${customerId}::uuid`);
    return rows;
  });

beforeAll(async () => {
  w = await portalStaffWorld();
}, 120_000);
afterAll(async () => {
  await w?.close();
});

describe('staff portal permissions and gates', () => {
  it('owner and mgrB read/issue/revoke; in-scope reads answer 200; POSTs need the invite permission', async () => {
    for (const key of ['owner', 'mgrB'] as const) {
      const get = await w.call(key, 'GET', `/customers/${w.k.kB}/portal`);
      expect(get.status, get.text).toBe(200);
      expect(get.headers['cache-control']).toBe('no-store');
      portalStaffStatusSchema.parse(json(get.text));
      const code = await w.call(key, 'POST', `/customers/${w.k.kB}/portal/code`, {
        purpose: 'register',
      });
      expect(code.status, code.text).toBe(201);
      expect(code.headers['cache-control']).toBe('no-store');
      portalStaffCodeSchema.parse(json(code.text));
      const revoke = await w.call(key, 'POST', `/customers/${w.k.kB}/portal/revoke`, {});
      expect(revoke.status, revoke.text).toBe(200);
      expect(revoke.headers['cache-control']).toBe('no-store');
      portalStaffRevokeSchema.parse(json(revoke.text));
    }
    for (const [key, id] of [
      ['viewAll', w.k.kSale],
      ['saleB', w.k.kSale],
    ] as const) {
      const get = await w.call(key, 'GET', `/customers/${id}/portal`);
      expect(get.status, get.text).toBe(200);
    }
    for (const key of ['ktvB', 'phoneOnly', 'viewAll'] as const) {
      for (const [path, body] of [
        [`/customers/${w.k.kSale}/portal/code`, { purpose: 'register' }],
        [`/customers/${w.k.kSale}/portal/revoke`, {}],
      ] as const) {
        const reply = await w.call(key, 'POST', path, body);
        expect(codeOf(reply), reply.text).toBe('403 PERMISSION_DENIED');
      }
    }
  });

  it('gate order: plan missing 403, portal disabled state/404, revoked grants 403 after cache invalidation', async () => {
    await w.setPlanMissing(true);
    try {
      expect(codeOf(await w.call('owner', 'GET', `/customers/${w.k.kB}/portal`))).toBe(
        '403 PORTAL_DISABLED',
      );
      expect(
        codeOf(
          await w.call('owner', 'POST', `/customers/${w.k.kB}/portal/code`, {
            purpose: 'register',
          }),
        ),
      ).toBe('403 PORTAL_DISABLED');
      expect(codeOf(await w.call('owner', 'POST', `/customers/${w.k.kB}/portal/revoke`, {}))).toBe(
        '403 PORTAL_DISABLED',
      );
    } finally {
      await w.setPlanMissing(false);
    }
    await w.setPortalEnabled(false);
    try {
      const get = await w.call('owner', 'GET', `/customers/${w.k.kB}/portal`);
      expect(get.status, get.text).toBe(200);
      expect(portalStaffStatusSchema.parse(json(get.text)).state).toBe('disabled');
      expect(
        codeOf(
          await w.call('owner', 'POST', `/customers/${w.k.kB}/portal/code`, {
            purpose: 'register',
          }),
        ),
      ).toBe('404 PORTAL_UNAVAILABLE');
      const disabledRevoke = await w.call(
        'owner',
        'POST',
        `/customers/${w.k.kB}/portal/revoke`,
        {},
      );
      expect(disabledRevoke.status, disabledRevoke.text).toBe(200);
      expect(
        portalStaffRevokeSchema.parse(json(disabledRevoke.text)).revoked,
      ).toBeGreaterThanOrEqual(0);
    } finally {
      await w.setPortalEnabled(true);
    }

    const staff = await w.createStaff('Portal revoked grants', [
      { permission: 'customer.view', scope: 'all' },
      { permission: 'customer.portal_invite', scope: 'all' },
    ]);
    const customer = await w.makeCustomerWithPhone(freshPhone(), 'Grant removal');
    const path = `/customers/${customer.customerId}/portal`;
    expect((await w.callAs(staff.actor, 'GET', path)).status).toBe(200);
    expect(
      (
        await w.callAs(staff.actor, 'POST', `${path}/code`, {
          purpose: 'register',
        })
      ).status,
    ).toBe(201);
    await staff.removeGrants();
    expect(codeOf(await w.callAs(staff.actor, 'GET', path))).toBe('403 PERMISSION_DENIED');
    expect(
      codeOf(
        await w.callAs(staff.actor, 'POST', `${path}/code`, {
          purpose: 'register',
        }),
      ),
    ).toBe('403 PERMISSION_DENIED');
  });

  it('revokes sessions permanently while the portal is disabled and they stay dead after re-enable', async () => {
    const customer = await w.makeCustomerWithPhone(freshPhone(), 'Disabled revoke');
    const account = await seedAccount(w.crypto, w.ta, {
      phone: customer.phone,
      password: PASS,
      customerId: customer.customerId,
    });
    const session = await seedSession(w.ta, account.accountId);
    await w.setPortalEnabled(false);
    try {
      const revoke = await w.call(
        'owner',
        'POST',
        `/customers/${customer.customerId}/portal/revoke`,
        {},
      );
      expect(revoke.status, revoke.text).toBe(200);
      expect(portalStaffRevokeSchema.parse(json(revoke.text)).revoked).toBeGreaterThanOrEqual(1);
    } finally {
      await w.setPortalEnabled(true);
    }
    const me = await portalCall('GET', '/portal/me', { cookie: session.token });
    expect(me.status, me.text).toBe(401);
    expect(problem(me).code).toBe('PORTAL_SESSION_INVALID');
  });

  it('answers one 404 body for out-of-scope, merged, foreign, other-tenant and malformed ids', async () => {
    const cases: { key: StaffActor; id: string; routes: ('get' | 'code' | 'revoke')[] }[] = [
      { key: 'saleB', id: w.k.kB, routes: ['get', 'code', 'revoke'] },
      { key: 'inviteBViewAll', id: w.k.kC, routes: ['code', 'revoke'] },
      { key: 'viewBInviteAll', id: w.k.kSale, routes: ['get', 'code', 'revoke'] },
      { key: 'owner', id: w.k.kMerged, routes: ['get', 'code', 'revoke'] },
      { key: 'owner', id: w.k.kForeign, routes: ['get', 'code', 'revoke'] },
      { key: 'ownerT2', id: w.k.kB, routes: ['get', 'code', 'revoke'] },
      { key: 'owner', id: 'not-a-uuid', routes: ['get', 'code', 'revoke'] },
    ];
    // RFC 9457 `instance` is the route pattern: compare causes within each endpoint, then across
    // endpoints without `instance`.
    const patterns = {
      get: '/customers/:id/portal',
      code: '/customers/:id/portal/code',
      revoke: '/customers/:id/portal/revoke',
    } as const;
    const bodies = new Map<string, Set<string>>();
    for (const { key, id, routes } of cases) {
      for (const route of routes) {
        const reply =
          route === 'get'
            ? await w.call(key, 'GET', `/customers/${id}/portal`)
            : route === 'code'
              ? await w.call(key, 'POST', `/customers/${id}/portal/code`, {
                  purpose: 'register',
                })
              : await w.call(key, 'POST', `/customers/${id}/portal/revoke`, {});
        expect(reply.status, `${key} ${route} ${id}: ${reply.text}`).toBe(404);
        const body = problemOf(reply.text);
        expect(body).toMatchObject({ status: 404, code: 'NOT_FOUND' });
        const pattern = patterns[route];
        const seen = bodies.get(pattern) ?? new Set<string>();
        seen.add(JSON.stringify(body));
        bodies.set(pattern, seen);
      }
    }
    expect([...bodies.keys()].sort()).toEqual(Object.values(patterns).sort());
    for (const [route, set] of bodies) {
      expect(set.size, route).toBe(1);
      expect(JSON.parse([...set][0]!).instance).toBe(route);
    }
    const withoutInstance = [...bodies.values()].map((set) => {
      const body = JSON.parse([...set][0]!) as Record<string, unknown>;
      delete body.instance;
      expect(body).not.toHaveProperty('detail');
      return JSON.stringify(body);
    });
    expect(new Set(withoutInstance).size).toBe(1);
    // invite-B + view-all sees kC on GET (the status route only needs customer.view).
    expect((await w.call('inviteBViewAll', 'GET', `/customers/${w.k.kC}/portal`)).status).toBe(200);
  });
});

describe('POST /customers/:id/portal/code', () => {
  it('issues a 15-minute counter code on kSale, reissues, registers the account and never leaks the code', async () => {
    const path = `/customers/${w.k.kSale}/portal/code`;
    const before = await countCustomers();
    const revealStatus = async (codeId: string) =>
      (await w.call('owner', 'POST', `${path}/${codeId}/reveal`, {})).status;
    const first = await w.call('owner', 'POST', path, { purpose: 'register' });
    expect(first.status, first.text).toBe(201);
    const code1 = portalStaffCodeSchema.parse(json(first.text));
    expect(code1.masked).toBe('XXXXXX');
    expect(code1.purpose).toBe('register');
    // The old code is scrubbed when the next one is issued: reveal it before that.
    const plain1 = await w.revealCode('owner', w.k.kSale, code1.codeId);
    // The response legitimately carries the codeId uuid, so check for the exact secret, not any 6 digits.
    expect(first.text).not.toContain(plain1);
    expect(code1.phoneMasked).toBe(maskPhone(PHONE_SALE));
    const row = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{
        id: string;
        source: string;
        customerId: string;
        issuedBy: string;
        purpose: string;
        lifetimeSeconds: number;
        noPhone: boolean;
      }>(sql`
        SELECT id, source, customer_id AS "customerId", issued_by AS "issuedBy", purpose,
          extract(epoch FROM (expires_at - created_at))::int AS "lifetimeSeconds",
          (position(convert_to(${PHONE_SALE}, 'UTF8') in phone_enc) = 0
            AND position(convert_to('0987654321', 'UTF8') in phone_enc) = 0) AS "noPhone"
        FROM customer_verification_codes
        WHERE tenant_id = ${w.ta}::uuid AND customer_id = ${w.k.kSale}::uuid
          AND source = 'counter' AND purpose = 'register'
        ORDER BY created_at DESC, id DESC LIMIT 1`);
      return rows[0]!;
    });
    expect(row).toMatchObject({
      source: 'counter',
      customerId: w.k.kSale,
      issuedBy: w.actors.owner.userId,
      purpose: 'register',
      lifetimeSeconds: 15 * 60,
      noPhone: true,
    });
    const audit = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{
        objectId: string;
        actorKind: string;
        actorId: string;
        after: unknown;
        text: string;
      }>(sql`
        SELECT object_id::text AS "objectId", actor_kind AS "actorKind",
          actor_id::text AS "actorId", after, audit_logs::text AS text
        FROM audit_logs WHERE action = 'portal.code_issued' AND object_id = ${row.id}::uuid`);
      return rows[0]!;
    });
    expect(audit).toMatchObject({
      objectId: row.id,
      actorKind: 'user',
      actorId: w.actors.owner.userId,
      after: { purpose: 'register', source: 'counter', customerId: w.k.kSale, origin: 'customer' },
    });
    expect(audit.text).not.toContain(plain1);

    const status = await w.call('owner', 'GET', `/customers/${w.k.kSale}/portal`);
    expect(status.status, status.text).toBe(200);
    expect(status.text).not.toContain(plain1);
    expect(status.text).not.toContain(PHONE_SALE);

    const second = await w.call('owner', 'POST', path, { purpose: 'register' });
    expect(second.status, second.text).toBe(201);
    const code2 = portalStaffCodeSchema.parse(json(second.text));
    expect(code2.codeId).not.toBe(code1.codeId);
    const plain2 = await w.revealCode('owner', w.k.kSale, code2.codeId);
    expect(second.text).not.toContain(plain2);
    expect(plain2).not.toBe(plain1);
    expect(await revealStatus(code1.codeId)).toBe(409);
    const stale = await portalCall('POST', '/portal/auth/verify', {
      body: { phone: PHONE_SALE, purpose: 'register', code: plain1 },
    });
    expect(stale.status, stale.text).toBe(400);
    expect(problem(stale).code).toBe('PORTAL_PROOF_INVALID');
    expect(stale.text).not.toContain(plain1);

    const verified = await portalCall('POST', '/portal/auth/verify', {
      body: { phone: PHONE_SALE, purpose: 'register', code: plain2 },
    });
    expect(verified.status, verified.text).toBe(200);
    const ticket = (json(verified.text) as { ticket: string }).ticket;
    expect(await sessionsOfCustomer(w.k.kSale)).toHaveLength(0);
    const registered = await portalCall('POST', '/portal/auth/register', {
      body: {
        ticket,
        fullName: 'Portal Sale',
        password: 'Register-pass-7x',
        termsVersion: TERMS,
        acceptTerms: true,
      },
    });
    expect(registered.status, registered.text).toBe(204);
    expect(registered.text).not.toContain(plain2);
    const accounts = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{ id: string; customerId: string }>(sql`
        SELECT id, customer_id AS "customerId" FROM customer_accounts
        WHERE tenant_id = ${w.ta}::uuid AND customer_id = ${w.k.kSale}::uuid`);
      return rows;
    });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.customerId).toBe(w.k.kSale);
    expect(await countCustomers()).toBe(before);

    const third = await w.call('owner', 'POST', path, { purpose: 'reset' });
    expect(third.status, third.text).toBe(201);
    const code3 = portalStaffCodeSchema.parse(json(third.text));
    expect(code3.purpose).toBe('reset');
    const plain3 = await w.revealCode('owner', w.k.kSale, code3.codeId);
    expect(third.text).not.toContain(plain3);
    expect(plain3).not.toBe(plain2);

    const outbox = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{ payload: string }>(sql`
        SELECT payload::text AS payload FROM outbox_events WHERE tenant_id = ${w.ta}::uuid`);
      return rows.map((r) => r.payload).join('\n');
    });
    const logText = w.logs.join('\n');
    for (const code of [plain1, plain2, plain3]) {
      expect(logText).not.toContain(code);
      expect(outbox).not.toContain(code);
      expect(stale.text).not.toContain(code);
      expect(status.text).not.toContain(code);
      expect(audit.text).not.toContain(code);
    }
  });

  it('answers 409 for no phone, two phones without an id, register with an account and reset without', async () => {
    expect(
      codeOf(
        await w.call('owner', 'POST', `/customers/${w.k.kC}/portal/code`, {
          purpose: 'register',
        }),
      ),
    ).toBe('409 PORTAL_CUSTOMER_NO_PHONE');
    const twoPhones = await w.call('owner', 'POST', `/customers/${w.k.kTwo}/portal/code`, {
      purpose: 'register',
    });
    expect(codeOf(twoPhones)).toBe('409 PORTAL_PHONE_REQUIRED');
    const withIdentity = await w.call('owner', 'POST', `/customers/${w.k.kTwo}/portal/code`, {
      purpose: 'register',
      phoneIdentityId: w.twoPhones.identityIds[0],
    });
    expect(withIdentity.status, withIdentity.text).toBe(201);
    portalStaffCodeSchema.parse(json(withIdentity.text));
    const foreignIdentity = await w.call('owner', 'POST', `/customers/${w.k.kTwo}/portal/code`, {
      purpose: 'register',
      phoneIdentityId: w.phoneIdentityB,
    });
    expect(codeOf(foreignIdentity)).toBe('404 NOT_FOUND');
    const resetNoAccount = await w.call('owner', 'POST', `/customers/${w.k.kTwo}/portal/code`, {
      purpose: 'reset',
      phoneIdentityId: w.twoPhones.identityIds[0],
    });
    expect(codeOf(resetNoAccount)).toBe('409 PORTAL_CODE_NOT_APPLICABLE');
    const registerWithAccount = await w.call(
      'owner',
      'POST',
      `/customers/${w.k.kSale}/portal/code`,
      { purpose: 'register' },
    );
    expect(codeOf(registerWithAccount)).toBe('409 PORTAL_CODE_NOT_APPLICABLE');
  });

  it('limits 5 per customer and 30 per user per hour with Retry-After', async () => {
    const customerLimit = await w.createStaff('Portal customer limit', [
      { permission: 'customer.view', scope: 'all' },
      { permission: 'customer.portal_invite', scope: 'all' },
    ]);
    const limited = await w.makeCustomerWithPhone(freshPhone(), 'Customer limit');
    const path = `/customers/${limited.customerId}/portal/code`;
    for (let i = 0; i < 5; i += 1) {
      const reply = await w.callAs(customerLimit.actor, 'POST', path, { purpose: 'register' });
      expect(reply.status, reply.text).toBe(201);
    }
    const sixth = await w.callAs(customerLimit.actor, 'POST', path, { purpose: 'register' });
    expect(sixth.status, sixth.text).toBe(429);
    expect(problem(sixth).code).toBe('TOO_MANY_REQUESTS');
    retryAfterOf(sixth);
    expect(sixth.text).not.toContain(limited.phone);

    const userLimit = await w.createStaff('Portal user limit', [
      { permission: 'customer.view', scope: 'all' },
      { permission: 'customer.portal_invite', scope: 'all' },
    ]);
    const customers = [];
    for (let i = 0; i < 7; i += 1)
      customers.push(await w.makeCustomerWithPhone(freshPhone(), `User limit ${i}`));
    for (let c = 0; c < 6; c += 1) {
      for (let i = 0; i < 5; i += 1) {
        const reply = await w.callAs(
          userLimit.actor,
          'POST',
          `/customers/${customers[c]!.customerId}/portal/code`,
          { purpose: 'register' },
        );
        expect(reply.status, reply.text).toBe(201);
      }
    }
    const thirtyFirst = await w.callAs(
      userLimit.actor,
      'POST',
      `/customers/${customers[6]!.customerId}/portal/code`,
      { purpose: 'register' },
    );
    expect(thirtyFirst.status, thirtyFirst.text).toBe(429);
    expect(problem(thirtyFirst).code).toBe('TOO_MANY_REQUESTS');
    retryAfterOf(thirtyFirst);
  });

  it('two parallel issues leave one live code', async () => {
    const customer = await w.makeCustomerWithPhone(freshPhone(), 'Parallel');
    const path = `/customers/${customer.customerId}/portal/code`;
    const [a, b] = await Promise.all([
      w.call('owner', 'POST', path, { purpose: 'register' }),
      w.call('owner', 'POST', path, { purpose: 'register' }),
    ]);
    expect(a.status, a.text).toBe(201);
    expect(b.status, b.text).toBe(201);
    expect(portalStaffCodeSchema.parse(json(a.text)).codeId).not.toBe(
      portalStaffCodeSchema.parse(json(b.text)).codeId,
    );
    const live = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM customer_verification_codes
        WHERE tenant_id = ${w.ta}::uuid AND customer_id = ${customer.customerId}::uuid
          AND source = 'counter' AND purpose = 'register'
          AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > now()`);
      return rows[0]!.n;
    });
    expect(live).toBe(1);
  });
});

describe('POST /customers/:id/portal/revoke and GET status', () => {
  it('revokes two sessions for two accounts with one audit row per account; a replay revokes 0', async () => {
    const first = await seedAccount(w.crypto, w.ta, {
      phone: w.twoPhones.phones[0],
      password: PASS,
      customerId: w.k.kTwo,
    });
    const second = await seedAccount(w.crypto, w.ta, {
      phone: w.twoPhones.phones[1],
      password: PASS,
      customerId: w.k.kTwo,
    });
    const s1 = await seedSession(w.ta, first.accountId);
    const s2 = await seedSession(w.ta, second.accountId);
    const path = `/customers/${w.k.kTwo}/portal/revoke`;
    const reply = await w.call('owner', 'POST', path, {});
    expect(reply.status, reply.text).toBe(200);
    expect(portalStaffRevokeSchema.parse(json(reply.text))).toEqual({ revoked: 2 });
    const rows = await withTenant(w.ta, async (tx) => {
      const { rows: r } = await tx.execute<{
        id: string;
        revokeReason: string | null;
        revoked: boolean;
      }>(sql`
        SELECT id, revoke_reason AS "revokeReason", revoked_at IS NOT NULL AS revoked
        FROM customer_sessions
        WHERE tenant_id = ${w.ta}::uuid
          AND id IN (${s1.sessionId}::uuid, ${s2.sessionId}::uuid)`);
      return r;
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ revoked: true, revokeReason: 'staff' });
    const auditOf = () =>
      withTenant(w.ta, async (tx) => {
        const { rows: r } = await tx.execute<{
          objectId: string;
          actorKind: string;
          actorId: string;
          after: unknown;
        }>(sql`
          SELECT object_id::text AS "objectId", actor_kind AS "actorKind",
            actor_id::text AS "actorId", after
          FROM audit_logs WHERE action = 'portal.sessions_revoked'
            AND object_id IN (${first.accountId}::uuid, ${second.accountId}::uuid)
          ORDER BY object_id`);
        return r;
      });
    const audits = await auditOf();
    expect(audits).toHaveLength(2);
    expect(audits.map((a) => a.objectId).sort()).toEqual(
      [first.accountId, second.accountId].sort(),
    );
    for (const audit of audits) {
      expect(audit).toMatchObject({
        actorKind: 'user',
        actorId: w.actors.owner.userId,
        after: { reason: 'staff', count: 1 },
      });
    }
    for (const token of [s1.token, s2.token]) {
      const me = await portalCall('GET', '/portal/me', { cookie: token });
      expect(me.status, me.text).toBe(401);
    }
    const again = await w.call('owner', 'POST', path, {});
    expect(again.status, again.text).toBe(200);
    expect(portalStaffRevokeSchema.parse(json(again.text))).toEqual({ revoked: 0 });
    expect(await auditOf()).toHaveLength(2);
  });

  it('status: never used, used, two sessions, then revoked; keys exactly the contract', async () => {
    const path = `/customers/${w.k.kB}/portal`;
    const statusOf = async () => {
      const reply = await w.call('owner', 'GET', path);
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const body = portalStaffStatusSchema.parse(json(reply.text));
      expect(Object.keys(body).sort()).toEqual([
        'hasAccount',
        'lastLoginAt',
        'liveSessions',
        'phones',
        'state',
        'used',
      ]);
      for (const phone of body.phones)
        expect(Object.keys(phone).sort()).toEqual(['identityId', 'masked']);
      return body;
    };
    const initial = await statusOf();
    expect(initial).toMatchObject({
      state: 'available',
      hasAccount: false,
      used: false,
      lastLoginAt: null,
      liveSessions: 0,
    });
    expect(initial.phones).toEqual([{ identityId: w.phoneIdentityB, masked: maskPhone(PHONE_B) }]);
    const account = await seedAccount(w.crypto, w.ta, {
      phone: PHONE_B,
      password: PASS,
      customerId: w.k.kB,
    });
    const unused = await statusOf();
    expect(unused).toMatchObject({ hasAccount: true, used: true, liveSessions: 0 });
    await seedSession(w.ta, account.accountId);
    expect((await statusOf()).liveSessions).toBe(1);
    await seedSession(w.ta, account.accountId);
    const newest = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{ last: Date | string }>(sql`
        SELECT max(created_at) AS last FROM customer_sessions
        WHERE tenant_id = ${w.ta}::uuid AND customer_account_id = ${account.accountId}::uuid`);
      return new Date(rows[0]!.last).toISOString();
    });
    const used = await statusOf();
    expect(used).toMatchObject({
      hasAccount: true,
      used: true,
      liveSessions: 2,
      lastLoginAt: newest,
    });
    const revoke = await w.call('owner', 'POST', `${path}/revoke`, {});
    expect(revoke.status, revoke.text).toBe(200);
    expect(portalStaffRevokeSchema.parse(json(revoke.text))).toEqual({ revoked: 2 });
    const after = await statusOf();
    expect(after).toMatchObject({
      hasAccount: true,
      used: true,
      liveSessions: 0,
      lastLoginAt: newest,
    });
  });

  it('rejects a customer cookie on the staff route and a staff token on /portal/me', async () => {
    const customer = await w.makeCustomerWithPhone(freshPhone(), 'Cross auth');
    const account = await seedAccount(w.crypto, w.ta, {
      phone: customer.phone,
      password: PASS,
      customerId: customer.customerId,
    });
    const session = await seedSession(w.ta, account.accountId);
    const staffRoute = await portalCall('GET', `/customers/${customer.customerId}/portal`, {
      cookie: session.token,
    });
    expect(staffRoute.status, staffRoute.text).toBe(401);
    const me = await w.call('owner', 'GET', '/portal/me');
    expect(me.status, me.text).toBe(401);
  });
});
