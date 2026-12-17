// S11-08a: negative matrix of the customer-portal account flow over real HTTP + database
// (CLAUDE.md invariants 1, 7, 8; ADR 0003 M13, M17). One row refuses or isolates a combination
// that no other suite pins: a code on the wrong phone, a ticket on the wrong route or tenant, a
// password on the wrong account, a session on the wrong tenant or state. Synthetic phones, codes,
// tickets and passwords only; assertion messages carry labels, never a secret.
import { randomBytes } from 'node:crypto';
import {
  maskPhone,
  normalizePhone,
  PORTAL_SESSION_COOKIE,
  portalMeResponseSchema,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMerge } from '../../src/modules/customer/customer-merge.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { Reply } from '../support/http.js';
import { seedAccount, seedExpiredSession, seedSession } from './portal-account.fixture.js';
import {
  bodyOf,
  call,
  freshPhone,
  issueCodeRow,
  login,
  logout,
  me,
  OLD,
  problem,
  register,
  reset,
  resetTicketOf,
  rowsOf,
  startPortalApp,
  TERMS,
  ticketFor,
  tokenOf,
  verify,
} from './portal-flow.fixture.js';
import { portalWorld } from './portal.fixture.js';

type World = Awaited<ReturnType<typeof portalWorld>>;
type Host = 'a' | 'b' | 'c';
type Route = 'register' | 'reset';
const OTHER_PASS = 'Brand-new-pass-7';
let f: World;
let server: Awaited<ReturnType<typeof startPortalApp>>['server'];
let crypto: CryptoService;

const e164Of = (phone: string) => normalizePhone(phone)!;
const tenantOf = (host: Host) => ({ a: f.ta, b: f.tb, c: f.tc })[host];

const putSettings = async (actor: 'owner' | 'ownerB', patch: Record<string, unknown>) => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
  const reply = await f.call(actor, 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    enabled: true,
    ...patch,
  });
  expect(reply.status, `portal settings ${actor}`).toBe(200);
};

type Counts = {
  customer_accounts: number;
  customer_credentials: number;
  customer_sessions: number;
  customer_verification_tickets: number;
};
async function counts(tenantId: string): Promise<Counts> {
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ name: string; n: number }>(sql`
      SELECT 'customer_accounts' AS name, count(*)::int AS n FROM customer_accounts
      UNION ALL SELECT 'customer_credentials', count(*)::int FROM customer_credentials
      UNION ALL SELECT 'customer_sessions', count(*)::int FROM customer_sessions
      UNION ALL SELECT 'customer_verification_tickets', count(*)::int
        FROM customer_verification_tickets`);
    return Object.fromEntries(rows.map((row) => [row.name, row.n])) as Counts;
  });
}
const snapshotCounts = async () => ({ a: await counts(f.ta), b: await counts(f.tb) });
async function expectNoWrite(before: { a: Counts; b: Counts }, label: string): Promise<void> {
  expect(await counts(f.ta), `${label}: tenant A counts`).toEqual(before.a);
  expect(await counts(f.tb), `${label}: tenant B counts`).toEqual(before.b);
}

const codeRow = async (tenantId: string, id: string) => {
  const [row] = await rowsOf<{
    consumed_at: Date | null;
    invalidated_at: Date | null;
    failed_count: number;
  }>(
    tenantId,
    sql`SELECT consumed_at, invalidated_at, failed_count
    FROM customer_verification_codes WHERE id = ${id}::uuid`,
  );
  return row!;
};

const credential = (account: { tenantId: string; accountId: string }) =>
  withTenant(account.tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      password_hash: string;
      password_changed_at: Date;
      failed_count: number;
      locked_until: Date | null;
      lockout_level: number;
    }>(sql`SELECT password_hash, password_changed_at, failed_count, locked_until, lockout_level
      FROM customer_credentials WHERE customer_account_id = ${account.accountId}::uuid`);
    return rows[0]!;
  });

const sessionRows = (tenantId: string, accountId: string) =>
  rowsOf<{
    id: string;
    revoked_at: Date | null;
    revoke_reason: string | null;
    updated_at: Date;
    last_seen_at: Date | null;
  }>(
    tenantId,
    sql`SELECT id, revoked_at, revoke_reason, updated_at, last_seen_at
    FROM customer_sessions
    WHERE tenant_id = ${tenantId}::uuid AND customer_account_id = ${accountId}::uuid
    ORDER BY id`,
  );

const auditCount = (tenantId: string, action: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM audit_logs
        WHERE tenant_id = ${tenantId}::uuid AND action = ${action}`,
    );
    return rows[0]!.n;
  });

async function seedCustomer(tenantId: string, name: string): Promise<string> {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${id}::uuid, ${tenantId}::uuid, 'manual', ${name})`),
  );
  return id;
}

const customersOfPhone = (tenantId: string, phone: string) =>
  rowsOf<{ id: string }>(
    tenantId,
    sql`SELECT c.id FROM customer_identities i
    JOIN customers c ON (c.tenant_id, c.id) = (i.tenant_id, i.customer_id)
    WHERE i.kind = 'phone' AND i.value = ${e164Of(phone)}`,
  );

const customerRow = async (tenantId: string, id: string) =>
  (
    await rowsOf<Record<string, unknown>>(
      tenantId,
      sql`SELECT * FROM customers WHERE id = ${id}::uuid`,
    )
  )[0];
const accountRow = async (tenantId: string, id: string) =>
  (
    await rowsOf<Record<string, unknown>>(
      tenantId,
      sql`SELECT * FROM customer_accounts WHERE id = ${id}::uuid`,
    )
  )[0];

beforeAll(async () => {
  f = await portalWorld();
  await putSettings('owner', { termsVersion: TERMS, senderChannelAccountId: f.acctOk });
  await putSettings('ownerB', { termsVersion: TERMS, senderChannelAccountId: f.acctB });
  ({ server } = await startPortalApp(f));
  crypto = f.app.get(CryptoService, { strict: false });
});
afterAll(async () => {
  await server?.close();
  await f?.close();
});

describe('G1 verification code bound to its phone', () => {
  const refusals: Reply[] = [];
  const record = (reply: Reply, label: string) => {
    expect(reply.status, label).toBe(400);
    expect(problem(reply).code, label).toBe('PORTAL_PROOF_INVALID');
    refusals.push(reply);
    expect(new Set(refusals.map(bodyOf)).size, label).toBe(1);
  };
  const rows: { label: string; run: (label: string) => Promise<void> }[] = [
    {
      label: 'refuses the remote code of X on phone Y with no live code',
      run: async (label) => {
        const x = freshPhone();
        const y = freshPhone();
        const issued = await issueCodeRow({ phone: x });
        const before = await snapshotCounts();
        const reply = await verify('a', y, issued.code, 'register');
        await expectNoWrite(before, label);
        record(reply, label);
        const row = await codeRow(f.ta, issued.codeId);
        expect(row.consumed_at, label).toBeNull();
        expect(row.invalidated_at, label).toBeNull();
        expect(row.failed_count, label).toBe(0);
      },
    },
    {
      label: 'counts the attempt on the phone with its own live code and keeps both codes usable',
      run: async (label) => {
        const x = freshPhone();
        const y = freshPhone();
        const issuedX = await issueCodeRow({ phone: x });
        const issuedY = await issueCodeRow({ phone: y });
        const before = await snapshotCounts();
        const reply = await verify('a', y, issuedX.code, 'register');
        await expectNoWrite(before, label);
        record(reply, label);
        const rowY = await codeRow(f.ta, issuedY.codeId);
        expect(rowY.failed_count, label).toBe(1);
        expect(rowY.consumed_at, label).toBeNull();
        const rowX = await codeRow(f.ta, issuedX.codeId);
        expect(rowX.failed_count, label).toBe(0);
        expect(rowX.consumed_at, label).toBeNull();
        expect((await verify('a', y, issuedY.code, 'register')).status, label).toBe(200);
        expect((await verify('a', x, issuedX.code, 'register')).status, label).toBe(200);
      },
    },
    {
      label: 'refuses the counter code of customer A on another phone',
      run: async (label) => {
        const customer = await seedCustomer(f.ta, 'Counter owner');
        const pA = freshPhone();
        const pB = freshPhone();
        const issued = await issueCodeRow({
          phone: pA,
          source: 'counter',
          customerId: customer,
        });
        const before = await snapshotCounts();
        const reply = await verify('a', pB, issued.code, 'register');
        await expectNoWrite(before, label);
        record(reply, label);
        const row = await codeRow(f.ta, issued.codeId);
        expect(row.consumed_at, label).toBeNull();
        expect(row.invalidated_at, label).toBeNull();
        expect(row.failed_count, label).toBe(0);
      },
    },
    {
      label: 'answers an unissued well-formed code like any wrong code',
      run: async (label) => {
        const before = await snapshotCounts();
        const reply = await verify('a', freshPhone(), '000000', 'register');
        await expectNoWrite(before, label);
        record(reply, label);
      },
    },
  ];
  it.each(rows)(
    '$label',
    async ({ label, run }) => {
      await run(label);
    },
    30_000,
  );
});

type TicketKind = 'remote register' | 'counter register' | 'reset';
const issueKindTicket = async (kind: TicketKind): Promise<{ ticket: string }> => {
  if (kind === 'reset') {
    const account = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OLD });
    return { ticket: await resetTicketOf(account.phone, account.accountId) };
  }
  const phone = freshPhone();
  const ticket =
    kind === 'counter register'
      ? await ticketFor({
          phone,
          source: 'counter',
          customerId: await seedCustomer(f.ta, 'Counter owner'),
        })
      : await ticketFor({ phone });
  return { ticket };
};
const takeRoute = (route: Route, ticket: string) =>
  route === 'register' ? register('a', ticket) : reset('a', ticket, OTHER_PASS);

describe('G2 ticket × route × state', () => {
  const refusals: Record<Route, Reply[]> = { register: [], reset: [] };
  const recordRefusal = (route: Route, reply: Reply, label: string) => {
    expect(reply.status, label).toBe(400);
    expect(problem(reply).code, label).toBe('PORTAL_PROOF_INVALID');
    refusals[route].push(reply);
    expect(new Set(refusals[route].map(bodyOf)).size, label).toBe(1);
  };
  const kinds: { label: string; kind: TicketKind; ownRoute: Route }[] = [
    { label: 'remote register ticket', kind: 'remote register', ownRoute: 'register' },
    { label: 'counter register ticket', kind: 'counter register', ownRoute: 'register' },
    { label: 'reset ticket', kind: 'reset', ownRoute: 'reset' },
  ];
  it.each(kinds)(
    'accepts a fresh $label once on its own route and refuses every other pair',
    async ({ kind, ownRoute }) => {
      for (const route of ['register', 'reset'] as const) {
        for (const state of ['fresh', 'used'] as const) {
          const label = `${kind} on /${route} (${state})`;
          const { ticket } = await issueKindTicket(kind);
          if (state === 'fresh' && route === ownRoute) {
            const ok = await takeRoute(route, ticket);
            expect(ok.status, label).toBe(204);
            continue;
          }
          if (state === 'used') {
            const first = await takeRoute(ownRoute, ticket);
            expect(first.status, label).toBe(204);
          }
          const before = await snapshotCounts();
          const reply = await takeRoute(route, ticket);
          await expectNoWrite(before, label);
          recordRefusal(route, reply, label);
        }
      }
    },
    30_000,
  );
});

describe('G2 ticket stays live after a wrong-route refusal', () => {
  const refusals: Record<Route, Reply[]> = { register: [], reset: [] };
  const recordRefusal = (route: Route, reply: Reply, label: string) => {
    expect(reply.status, label).toBe(400);
    expect(problem(reply).code, label).toBe('PORTAL_PROOF_INVALID');
    refusals[route].push(reply);
    expect(new Set(refusals[route].map(bodyOf)).size, label).toBe(1);
  };
  const rows: { label: string; kind: Route; ticketKind: TicketKind }[] = [
    { label: 'register ticket posted to /reset', kind: 'register', ticketKind: 'remote register' },
    { label: 'reset ticket posted to /register', kind: 'reset', ticketKind: 'reset' },
  ];
  it.each(rows)(
    '$label then succeeds on its own route',
    async ({ label, kind, ticketKind }) => {
      const { ticket } = await issueKindTicket(ticketKind);
      const wrongRoute: Route = kind === 'register' ? 'reset' : 'register';
      const before = await snapshotCounts();
      const refused = await takeRoute(wrongRoute, ticket);
      await expectNoWrite(before, label);
      recordRefusal(wrongRoute, refused, label);
      const ok = await takeRoute(kind, ticket);
      expect(ok.status, label).toBe(204);
    },
    30_000,
  );
});

describe('G2 ticket of another tenant', () => {
  const refusals: Record<Route, Reply[]> = { register: [], reset: [] };
  const recordRefusal = (route: Route, reply: Reply, label: string) => {
    expect(reply.status, label).toBe(400);
    expect(problem(reply).code, label).toBe('PORTAL_PROOF_INVALID');
    refusals[route].push(reply);
    expect(new Set(refusals[route].map(bodyOf)).size, label).toBe(1);
  };
  const cases: { label: string; kind: Route; source: Host; target: Host }[] = [
    { label: 'register ticket of A on host B', kind: 'register', source: 'a', target: 'b' },
    { label: 'register ticket of B on host A', kind: 'register', source: 'b', target: 'a' },
    { label: 'reset ticket of A on host B', kind: 'reset', source: 'a', target: 'b' },
    { label: 'reset ticket of B on host A', kind: 'reset', source: 'b', target: 'a' },
  ];
  const issueOn = async (kind: Route, source: Host): Promise<string> => {
    const phone = freshPhone();
    if (kind === 'register') return ticketFor({ phone, host: source });
    const account = await seedAccount(crypto, tenantOf(source), { phone, password: OLD });
    return resetTicketOf(account.phone, account.accountId, source);
  };
  it.each(cases)(
    '$label is refused like any unknown ticket',
    async ({ label, kind, source, target }) => {
      const ticket = await issueOn(kind, source);
      const before = await snapshotCounts();
      const reply = await (kind === 'register'
        ? register(target, ticket)
        : reset(target, ticket, OTHER_PASS));
      await expectNoWrite(before, label);
      recordRefusal(kind, reply, label);
    },
    30_000,
  );
});

describe('G3 reset and session isolation', () => {
  it('resets only X: X new password works, X old and others are untouched', async () => {
    const x = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OLD });
    const y = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OTHER_PASS });
    const yBefore = await credential(y);
    const ticket = await resetTicketOf(x.phone, x.accountId);
    expect((await reset('a', ticket, OTHER_PASS)).status).toBe(204);
    expect((await login(x.phone, OTHER_PASS)).status).toBe(204);
    const beforeRefusals = await snapshotCounts();
    const oldReply = await login(x.phone, OLD);
    const unknownReply = await login(freshPhone(), OLD);
    await expectNoWrite(beforeRefusals, 'reset old password refusal');
    expect(oldReply.status).toBe(401);
    expect(problem(oldReply).code).toBe('PORTAL_LOGIN_FAILED');
    expect(unknownReply.status).toBe(401);
    expect(bodyOf(oldReply)).toBe(bodyOf(unknownReply));
    expect((await login(y.phone, OTHER_PASS)).status).toBe(204);
    expect((await credential(y)).password_hash).toBe(yBefore.password_hash);
  }, 30_000);

  it("refuses X's password on Y's phone with the same body as an unknown phone", async () => {
    const x = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OLD });
    const y = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OTHER_PASS });
    const before = await snapshotCounts();
    const label = "X's password on Y's phone";
    const reply = await login(y.phone, x.password);
    const unknown = await login(freshPhone(), x.password);
    await expectNoWrite(before, label);
    expect(reply.status, label).toBe(401);
    expect(problem(reply).code, label).toBe('PORTAL_LOGIN_FAILED');
    expect(unknown.status, label).toBe(401);
    expect(bodyOf(reply)).toBe(bodyOf(unknown));
  });

  it('isolates sessions of two customers and logout of X leaves Y signed in', async () => {
    const x = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OLD });
    const y = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OTHER_PASS });
    const sx = await seedSession(f.ta, x.accountId);
    const sy = await seedSession(f.ta, y.accountId);
    const meX = await me(sx.token);
    expect(meX.status).toBe(200);
    const viewX = portalMeResponseSchema.parse(JSON.parse(meX.text));
    expect(viewX.account.phoneMasked).toBe(maskPhone(e164Of(x.phone)));
    expect(meX.text).not.toContain(maskPhone(e164Of(y.phone)));
    expect(meX.text).not.toContain(x.phone);
    expect(meX.text).not.toContain(y.phone);
    expect((await logout(sx.token)).status).toBe(204);
    expect((await me(sy.token)).status).toBe(200);
    const rowsY = await sessionRows(f.ta, y.accountId);
    expect(rowsY).toHaveLength(1);
    expect(rowsY[0]!.revoked_at).toBeNull();
    expect(rowsY[0]!.revoke_reason).toBeNull();
  });

  it('registers phone X without touching another customer or account', async () => {
    const y = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OTHER_PASS });
    const yCustomerBefore = await customerRow(f.ta, y.customerId);
    const yAccountBefore = await accountRow(f.ta, y.accountId);
    const phone = freshPhone();
    const ticket = await ticketFor({ phone });
    const reply = await register('a', ticket);
    expect(reply.status).toBe(204);
    expect((await me(tokenOf(reply))).status).toBe(200);
    const newCustomer = (await customersOfPhone(f.ta, phone))[0]!;
    expect(newCustomer.id).not.toBe(y.customerId);
    const accounts = await rowsOf<{ id: string; customer_id: string }>(
      f.ta,
      sql`SELECT id, customer_id FROM customer_accounts
        WHERE customer_id = ${newCustomer.id}::uuid`,
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.customer_id).toBe(newCustomer.id);
    expect(await customerRow(f.ta, y.customerId)).toEqual(yCustomerBefore);
    expect(await accountRow(f.ta, y.accountId)).toEqual(yAccountBefore);
  }, 30_000);

  it('binds a counter ticket issued before a merge to the surviving customer', async () => {
    const a = await seedCustomer(f.ta, 'Merge source A');
    const b = await seedCustomer(f.ta, 'Merge survivor B');
    const phone = freshPhone();
    const ticket = await ticketFor({ phone, source: 'counter', customerId: a });
    await withTenant(f.ta, (tx) =>
      applyMerge(tx, { keptId: b, mergedId: a, actor: { kind: 'system' } }),
    );
    const reply = await register('a', ticket);
    expect(reply.status).toBe(204);
    expect((await me(tokenOf(reply))).status).toBe(200);
    const accounts = await rowsOf<{ id: string; customer_id: string }>(
      f.ta,
      sql`SELECT ac.id, ac.customer_id FROM customer_accounts ac
        JOIN customer_identities i ON (i.tenant_id, i.customer_id) = (ac.tenant_id, ac.customer_id)
        WHERE i.kind = 'phone' AND i.value = ${e164Of(phone)}`,
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.customer_id).toBe(b);
  }, 30_000);
});

describe('G4 cross-tenant isolation of portal sessions and logins', () => {
  const refusals: Record<'logout' | 'login', Reply[]> = { logout: [], login: [] };
  const record = (kind: 'logout' | 'login', reply: Reply, label: string) => {
    expect(reply.status, label).toBe(401);
    expect(problem(reply).code, label).toBe(
      kind === 'logout' ? 'PORTAL_SESSION_INVALID' : 'PORTAL_LOGIN_FAILED',
    );
    refusals[kind].push(reply);
    expect(new Set(refusals[kind].map(bodyOf)).size, label).toBe(1);
  };
  const rows: { label: string; kind: 'logout' | 'login'; run: (label: string) => Promise<void> }[] =
    [
      {
        label: 'logout of a tenant A cookie on host B',
        kind: 'logout',
        run: async (label) => {
          const account = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OLD });
          const session = await seedSession(f.ta, account.accountId);
          const sessionsBefore = await sessionRows(f.ta, account.accountId);
          const auditBeforeA = await auditCount(f.ta, 'portal.logout');
          const auditBeforeB = await auditCount(f.tb, 'portal.logout');
          const before = await snapshotCounts();
          const reply = await logout(session.token, 'b');
          await expectNoWrite(before, label);
          record('logout', reply, label);
          expect(await sessionRows(f.ta, account.accountId)).toEqual(sessionsBefore);
          expect(await auditCount(f.ta, 'portal.logout')).toBe(auditBeforeA);
          expect(await auditCount(f.tb, 'portal.logout')).toBe(auditBeforeB);
        },
      },
      {
        label: 'login with the password of the same phone in another tenant',
        kind: 'login',
        run: async (label) => {
          const phone = freshPhone();
          const accountA = await seedAccount(crypto, f.ta, { phone, password: OLD });
          await seedAccount(crypto, f.tb, { phone, password: OTHER_PASS });
          const credA = await credential(accountA);
          const before = await snapshotCounts();
          const reply = await login(phone, OLD, 'b');
          const unknown = await login(freshPhone(), OLD, 'b');
          await expectNoWrite(before, label);
          record('login', reply, label);
          expect(unknown.status, label).toBe(401);
          expect(bodyOf(reply)).toBe(bodyOf(unknown));
          expect(await credential(accountA)).toEqual(credA);
        },
      },
    ];
  it.each(rows)('$label', async ({ label, run }) => {
    await run(label);
  });
});

const SESSION_STATES = [
  'revoked by staff revoke',
  'expired',
  'merged-away customer',
  'duplicate cookie',
  'no cookie',
  'malformed',
] as const;

describe('G5 session state × /logout', () => {
  const refusals: Reply[] = [];
  it.each(SESSION_STATES)(
    '%s is refused without a logout audit or session change',
    async (state) => {
      const account = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OLD });
      let cookie: string | undefined;
      if (state === 'revoked by staff revoke') {
        const session = await seedSession(f.ta, account.accountId);
        const revoke = await f.call(
          'owner',
          'POST',
          `/customers/${account.customerId}/portal/revoke`,
          {},
        );
        expect(revoke.status, 'staff revoke').toBe(200);
        cookie = session.token;
      } else if (state === 'expired') {
        cookie = await seedExpiredSession(f.ta, account.accountId);
      } else if (state === 'merged-away customer') {
        const kept = await seedCustomer(f.ta, 'Kept profile');
        const session = await seedSession(f.ta, account.accountId);
        await withTenant(f.ta, (tx) =>
          applyMerge(tx, {
            keptId: kept,
            mergedId: account.customerId,
            actor: { kind: 'system' },
          }),
        );
        cookie = session.token;
      } else if (state === 'duplicate cookie') {
        const session = await seedSession(f.ta, account.accountId);
        cookie = `${session.token}; ${PORTAL_SESSION_COOKIE}=${session.token}`;
      } else if (state === 'malformed') {
        await seedSession(f.ta, account.accountId);
        cookie = 'short';
      } else {
        await seedSession(f.ta, account.accountId);
        cookie = undefined;
      }
      const sessionsBefore = await sessionRows(f.ta, account.accountId);
      const auditBeforeA = await auditCount(f.ta, 'portal.logout');
      const auditBeforeB = await auditCount(f.tb, 'portal.logout');
      const before = await snapshotCounts();
      const reply = await logout(cookie);
      await expectNoWrite(before, state);
      expect(reply.status, state).toBe(401);
      expect(problem(reply).code, state).toBe('PORTAL_SESSION_INVALID');
      expect(await sessionRows(f.ta, account.accountId), state).toEqual(sessionsBefore);
      expect(await auditCount(f.ta, 'portal.logout'), state).toBe(auditBeforeA);
      expect(await auditCount(f.tb, 'portal.logout'), state).toBe(auditBeforeB);
      refusals.push(reply);
      expect(new Set(refusals.map(bodyOf)).size, state).toBe(1);
    },
  );
});

const pushCount = (tenantId: string) =>
  rowsOf<{ n: number }>(
    tenantId,
    sql`SELECT count(*)::int AS n FROM customer_push_subscriptions`,
  ).then((rows) => rows[0]!.n);

describe('G7 session state × push routes (S12-03b)', () => {
  const PUSH = '/portal/me/push-subscriptions';
  const routes = [
    ['POST', 'portalPushSubscribe', { body: {} }],
    ['DELETE', 'portalPushUnsubscribe', {}],
    ['GET', 'portalPushStatus', {}],
  ] as const;
  const refusals: Reply[] = [];
  it.each(SESSION_STATES)(
    '%s is refused on every push route without a push row change',
    async (state) => {
      const account = await seedAccount(crypto, f.ta, { phone: freshPhone(), password: OLD });
      let cookie: string | undefined;
      if (state === 'revoked by staff revoke') {
        const session = await seedSession(f.ta, account.accountId);
        await withTenant(f.ta, (tx) =>
          tx.execute(sql`INSERT INTO customer_push_subscriptions
            (id, tenant_id, customer_account_id, customer_session_id, endpoint_enc, p256dh_enc,
             auth_enc, key_version, endpoint_bidx)
            VALUES (${uuidv7()}::uuid, ${f.ta}::uuid, ${account.accountId}::uuid,
              ${session.sessionId}::uuid, ${randomBytes(40)}, ${randomBytes(40)},
              ${randomBytes(40)}, 1, ${randomBytes(32)})`),
        );
        expect(await pushCount(f.ta), 'seeded device').toBeGreaterThanOrEqual(1);
        const before = await pushCount(f.ta);
        const revoke = await f.call(
          'owner',
          'POST',
          `/customers/${account.customerId}/portal/revoke`,
          {},
        );
        expect(revoke.status, 'staff revoke').toBe(200);
        expect(await pushCount(f.ta), 'staff revoke deletes the device').toBe(before - 1);
        cookie = session.token;
      } else if (state === 'expired') {
        cookie = await seedExpiredSession(f.ta, account.accountId);
      } else if (state === 'merged-away customer') {
        const kept = await seedCustomer(f.ta, 'Kept profile');
        const session = await seedSession(f.ta, account.accountId);
        await withTenant(f.ta, (tx) =>
          applyMerge(tx, {
            keptId: kept,
            mergedId: account.customerId,
            actor: { kind: 'system' },
          }),
        );
        cookie = session.token;
      } else if (state === 'duplicate cookie') {
        const session = await seedSession(f.ta, account.accountId);
        cookie = `${session.token}; ${PORTAL_SESSION_COOKIE}=${session.token}`;
      } else if (state === 'malformed') {
        await seedSession(f.ta, account.accountId);
        cookie = 'short';
      } else {
        await seedSession(f.ta, account.accountId);
        cookie = undefined;
      }
      const before = { a: await pushCount(f.ta), b: await pushCount(f.tb) };
      for (const [method, label, extra] of routes) {
        const reply = await call('a', method, PUSH, {
          ...(cookie === undefined ? {} : { cookie }),
          ...extra,
        });
        expect(reply.status, `${state} ${label}`).toBe(401);
        expect(problem(reply).code, `${state} ${label}`).toBe('PORTAL_SESSION_INVALID');
        refusals.push(reply);
      }
      expect(new Set(refusals.map(bodyOf)).size, state).toBe(1);
      expect({ a: await pushCount(f.ta), b: await pushCount(f.tb) }, state).toEqual(before);
    },
  );
});

const BAD_TICKETS = [
  { label: 'empty ticket', value: '' },
  { label: '42-character ticket', value: 'A'.repeat(42) },
  { label: '44-character ticket', value: 'A'.repeat(44) },
  { label: '43-character ticket with plus', value: `${'A'.repeat(42)}+` },
] as const;

describe('G6 ticket boundaries', () => {
  const refusals: Record<Route, Reply[]> = { register: [], reset: [] };
  const rows = (['register', 'reset'] as const).flatMap((route) =>
    BAD_TICKETS.map((bad) => ({ route, ...bad })),
  );
  it.each(rows)(
    '$route refuses a $label as BAD_REQUEST without writing',
    async ({ route, label, value }) => {
      const before = await snapshotCounts();
      const reply =
        route === 'register' ? await register('a', value) : await reset('a', value, OTHER_PASS);
      await expectNoWrite(before, `${route} ${label}`);
      expect(reply.status, label).toBe(400);
      expect(problem(reply).code, label).toBe('BAD_REQUEST');
      refusals[route].push(reply);
      expect(new Set(refusals[route].map(bodyOf)).size, label).toBe(1);
    },
  );
});
