// S32-08b; invariants 1, 2, 7, 11: real HTTP, scopes, RLS and numbers of the grant balance report.
import {
  balanceReportBalanced,
  type CustomerBalanceReport,
  customerBalanceReportSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { rawCredit, rawGrant, todayPlus } from '../customer/customer-balance-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import {
  bindHost,
  call,
  codeOf,
  signedIn,
  startServer,
  type Server,
} from '../support/session-http.js';

let server: Server;
beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

const M = 1_000_000;
const K = 'from=2026-12-10&to=2026-12-12';
/** 10:00 in Vietnam on that December 2026 day. */
const dec = (day: number) => `2026-12-${String(day).padStart(2, '0')}T03:00:00Z`;

type Numbers = Omit<CustomerBalanceReport, 'from' | 'to' | 'timeZone' | 'byBranch'>;
/** The six numbers, the ones not named being zero. */
const numbers = (n: Partial<Numbers>): Numbers => ({
  openingVnd: 0,
  issuedVnd: 0,
  spentVnd: 0,
  expiredVnd: 0,
  voidedVnd: 0,
  closingVnd: 0,
  ...n,
});

async function fixture() {
  const tenantId = await createTestTenant(`Balance report ${uuidv7()}`);
  const host = `balance-report-${uuidv7()}.spa.localhost`;
  bindHost(host, tenantId);
  const [owner, manager, sale, denied] = await Promise.all(
    ['Owner', 'Manager', 'Sale', 'Custom'].map((name) => signedIn(tenantId, name)),
  );
  const [a, b, customerId, serviceId] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    const roles = await seedSystemRoles(tx, tenantId);
    await tx.execute(sql`INSERT INTO branches(id,tenant_id,name)
      VALUES (${a},${tenantId},'Branch A'),(${b},${tenantId},'Branch B')`);
    const noReports = uuidv7();
    await tx.execute(
      sql`INSERT INTO roles(id,tenant_id,name) VALUES (${noReports},${tenantId},'No reports')`,
    );
    for (const [who, role, branch] of [
      [owner!, roles.owner, null],
      [manager!, roles.manager, a],
      [sale!, roles.sale, a],
      [denied!, noReports, null],
    ] as const) {
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${tenantId},${who.userId},${role},${branch})`);
    }
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${customerId},${tenantId},'manual','PRIVATE-CUSTOMER-MARKER')`);
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes,cleanup_minutes)
      VALUES (${serviceId},${tenantId},'Treatment',30,0)`);
  });
  const ownerId = owner!.userId;

  /** An order with one service line; with `cancelledAt` it is cancelled at that time. */
  const order = async (
    input: { branchId?: string; createdAt?: string; cancelledAt?: string } = {},
  ) => {
    const id = uuidv7();
    const createdAt = input.createdAt ?? dec(1);
    const cancelled = input.cancelledAt !== undefined;
    await asOwnerTenant(tenantId, async (client) => {
      await client.query(
        `INSERT INTO customer_orders
          (id, tenant_id, customer_id, branch_id, status, cancel_reason, version, created_by,
           created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz)`,
        [
          id,
          tenantId,
          customerId,
          input.branchId ?? a,
          cancelled ? 'cancelled' : 'active',
          cancelled ? 'Cancel' : null,
          cancelled ? 2 : 1,
          ownerId,
          createdAt,
          input.cancelledAt ?? createdAt,
        ],
      );
      await client.query(
        `INSERT INTO customer_order_items
          (id, tenant_id, order_id, kind, service_id, unit_price_vnd, created_at)
         VALUES ($1, $2, $3, 'service', $4, $5, $6::timestamptz)`,
        [uuidv7(), tenantId, id, serviceId, 20 * M, createdAt],
      );
    });
    return id;
  };

  const ledger = async (row: {
    kind: 'payment' | 'reversal' | 'credit' | 'grant' | 'grant_close';
    amountVnd: number;
    createdAt: string;
    branchId?: string;
    customerId?: string;
    orderId?: string | null;
    grantId?: string | null;
    method?: 'cash' | 'credit' | 'grant';
    reason?: string | null;
    grantSource?: 'adjustment';
    expiresOn?: string | null;
    closeReason?: 'expired' | 'voided';
    reverses?: string;
  }) => {
    const id = uuidv7();
    await asOwnerTenant(tenantId, (client) =>
      client.query(
        `INSERT INTO customer_payments
          (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind, grant_id,
           reason, grant_source, expires_on, close_reason, reverses_payment_id, actor_user_id,
           created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::date, $13, $14, $15,
                 $16::timestamptz)`,
        [
          id,
          tenantId,
          row.customerId ?? customerId,
          row.orderId ?? null,
          row.branchId ?? a,
          row.amountVnd,
          row.method ?? 'cash',
          row.kind,
          row.grantId ?? null,
          row.reason ?? null,
          row.grantSource ?? null,
          row.expiresOn ?? null,
          row.closeReason ?? null,
          row.reverses ?? null,
          ownerId,
          row.createdAt,
        ],
      ),
    );
    return id;
  };
  const grant = (
    amountVnd: number,
    createdAt: string,
    extra: { expiresOn?: string; branchId?: string; customerId?: string } = {},
  ) =>
    ledger({
      kind: 'grant',
      method: 'grant',
      grantSource: 'adjustment',
      reason: 'Test grant',
      amountVnd,
      createdAt,
      ...extra,
    });
  const credit = (
    grantId: string | null,
    orderId: string,
    amountVnd: number,
    createdAt: string,
    extra: { branchId?: string; customerId?: string } = {},
  ) =>
    ledger({
      kind: 'credit',
      method: 'credit',
      grantId,
      orderId,
      amountVnd,
      createdAt,
      ...extra,
    });
  const close = (
    grantId: string,
    amountVnd: number,
    closeReason: 'expired' | 'voided',
    createdAt: string,
  ) => ledger({ kind: 'grant_close', method: 'grant', grantId, closeReason, amountVnd, createdAt });

  const get = (token = owner!.token, query = K, onHost = host) =>
    call(server, 'GET', onHost, `/reports/customer-balance?${query}`, token);
  const parsed = async (query = K, token = owner!.token): Promise<CustomerBalanceReport> => {
    const reply = await get(token, query);
    expect(reply.status, reply.text).toBe(200);
    return customerBalanceReportSchema.parse(JSON.parse(reply.text));
  };
  /** The owner's unfiltered report: the whole brand, so it must balance. */
  const brand = async (query = K) => {
    const report = await parsed(query);
    expect(balanceReportBalanced(report), JSON.stringify(report)).toBe(true);
    return report;
  };
  return {
    tenantId,
    host,
    a,
    b,
    customerId,
    owner: owner!,
    manager: manager!,
    sale: sale!,
    denied: denied!,
    order,
    ledger,
    grant,
    credit,
    close,
    get,
    parsed,
    brand,
  };
}

describe('customer balance report HTTP', () => {
  it('counts a grant of the period and its spend; no-store; no customer marker', async () => {
    const f = await fixture();
    const grantId = await f.grant(10 * M, dec(11));
    await f.credit(grantId, await f.order(), 3 * M, dec(12));
    const reply = await f.get();
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.text).not.toContain('PRIVATE-CUSTOMER-MARKER');
    const report = await f.brand();
    const expected = numbers({ issuedVnd: 10 * M, spentVnd: 3 * M, closingVnd: 7 * M });
    expect(report).toEqual({
      from: '2026-12-10',
      to: '2026-12-12',
      timeZone: 'Asia/Ho_Chi_Minh',
      ...expected,
      byBranch: [{ branchId: f.a, branchName: 'Branch A', ...expected }],
    });
  });

  it('opens with a grant made before the period', async () => {
    const f = await fixture();
    const grantId = await f.grant(10 * M, dec(5));
    await f.credit(grantId, await f.order(), 3 * M, dec(11));
    expect(await f.brand()).toMatchObject(
      numbers({ openingVnd: 10 * M, spentVnd: 3 * M, closingVnd: 7 * M }),
    );
  });

  it('gives a spend back in the period that cancels the order, not in the earlier one', async () => {
    const f = await fixture();
    const grantId = await f.grant(10 * M, dec(5));
    const orderId = await f.order({ createdAt: dec(5), cancelledAt: dec(11) });
    await f.credit(grantId, orderId, 3 * M, dec(6));
    expect(await f.brand()).toMatchObject(
      numbers({ openingVnd: 7 * M, spentVnd: -3 * M, closingVnd: 10 * M }),
    );
    expect(await f.brand('from=2026-12-05&to=2026-12-07')).toMatchObject(
      numbers({ issuedVnd: 10 * M, spentVnd: 3 * M, closingVnd: 7 * M }),
    );
  });

  it('nets to nothing a spend cancelled within the same period', async () => {
    const f = await fixture();
    const grantId = await f.grant(10 * M, dec(5));
    const orderId = await f.order({ createdAt: dec(10), cancelledAt: dec(11) });
    await f.credit(grantId, orderId, 3 * M, dec(10));
    expect(await f.brand()).toMatchObject(numbers({ openingVnd: 10 * M, closingVnd: 10 * M }));
  });

  it('expires by the last day, with or without the expiry row', async () => {
    const f = await fixture();
    const grantId = await f.grant(10 * M, dec(5), { expiresOn: '2026-12-11' });
    const expected = numbers({ openingVnd: 10 * M, expiredVnd: 10 * M });
    expect(await f.brand()).toMatchObject(expected);
    await f.close(grantId, 10 * M, 'expired', dec(12));
    expect(await f.brand()).toMatchObject(expected);
  });

  it('keeps a grant through its last day and expires it in the next period', async () => {
    const f = await fixture();
    await f.grant(10 * M, dec(5), { expiresOn: '2026-12-12' });
    expect(await f.brand()).toMatchObject(numbers({ openingVnd: 10 * M, closingVnd: 10 * M }));
    expect(await f.brand('from=2026-12-13&to=2026-12-14')).toMatchObject(
      numbers({ openingVnd: 10 * M, expiredVnd: 10 * M }),
    );
  });

  it('expires what a cancellation gives back to a grant already past its day', async () => {
    const f = await fixture();
    const grantId = await f.grant(10 * M, dec(1), { expiresOn: '2026-12-10' });
    const orderId = await f.order({ createdAt: dec(5), cancelledAt: dec(12) });
    await f.credit(grantId, orderId, 3 * M, dec(5));
    expect(await f.brand()).toMatchObject(
      numbers({ openingVnd: 7 * M, spentVnd: -3 * M, expiredVnd: 10 * M }),
    );
  });

  it('counts a voided grant', async () => {
    const f = await fixture();
    const grantId = await f.grant(10 * M, dec(11));
    await f.close(grantId, 10 * M, 'voided', dec(12));
    expect(await f.brand()).toMatchObject(numbers({ issuedVnd: 10 * M, voidedVnd: 10 * M }));
  });

  it('splits the period at midnight in Vietnam', async () => {
    const f = await fixture();
    await f.grant(1 * M, '2026-12-09T16:59:59.999Z');
    await f.grant(2 * M, '2026-12-09T17:00:00Z');
    expect(await f.brand()).toMatchObject(
      numbers({ openingVnd: 1 * M, issuedVnd: 2 * M, closingVnd: 3 * M }),
    );
  });

  it('puts spent at the branch of the order and the rest at the branch of the grant', async () => {
    const f = await fixture();
    const grantId = await f.grant(10 * M, dec(11));
    const orderId = await f.order({ branchId: f.b });
    await f.credit(grantId, orderId, 4 * M, dec(12), { branchId: f.b });
    const report = await f.brand();
    expect(report).toMatchObject(
      numbers({ issuedVnd: 10 * M, spentVnd: 4 * M, closingVnd: 6 * M }),
    );
    expect(report.byBranch).toEqual([
      {
        branchId: f.a,
        branchName: 'Branch A',
        ...numbers({ issuedVnd: 10 * M, closingVnd: 6 * M }),
      },
      { branchId: f.b, branchName: 'Branch B', ...numbers({ spentVnd: 4 * M }) },
    ]);

    const reply = await f.get(f.manager.token);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.text).not.toContain(f.b);
    expect(reply.text).not.toContain('Branch B');
    const own = numbers({ issuedVnd: 10 * M, closingVnd: 6 * M });
    expect(await f.parsed(K, f.manager.token)).toMatchObject({
      ...own,
      byBranch: [{ branchId: f.a, branchName: 'Branch A', ...own }],
    });
    expect(await f.parsed(`${K}&branchIds=${f.b}`, f.manager.token)).toMatchObject({
      ...numbers({}),
      byBranch: [],
    });
  });

  it('answers zeros to an own scope', async () => {
    const f = await fixture();
    await f.grant(10 * M, dec(11));
    expect(await f.parsed(K, f.sale.token)).toMatchObject({ ...numbers({}), byBranch: [] });
  });

  it('403 without report.view and right after the permission is revoked', async () => {
    const f = await fixture();
    expect(codeOf(await f.get(f.denied.token))).toBe('403 PERMISSION_DENIED');
    expect((await f.get(f.manager.token)).status).toBe(200);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE permission_key='report.view'
        AND role_id IN (SELECT role_id FROM user_branch_roles WHERE user_id=${f.manager.userId})`),
    );
    expect(codeOf(await f.get(f.manager.token))).toBe('403 PERMISSION_DENIED');
  });

  it('keeps tenants apart: numbers do not change and a foreign branch is empty', async () => {
    const f = await fixture();
    await f.grant(10 * M, dec(11));
    const before = await f.brand();
    const g = await fixture();
    await g.grant(99 * M, dec(11), { branchId: g.b });
    expect(await f.brand()).toEqual(before);
    expect(await g.parsed(`${K}&branchIds=${f.a}`)).toMatchObject({
      ...numbers({}),
      byBranch: [],
    });
  });

  it('keeps the numbers of a grant whose profile is merged away', async () => {
    const f = await fixture();
    const merged = uuidv7();
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO customers(id,tenant_id,source)
        VALUES (${merged},${f.tenantId},'manual')`),
    );
    await f.grant(10 * M, dec(11), { customerId: merged });
    const before = await f.brand();
    expect(before.closingVnd).toBe(10 * M);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${f.customerId}::uuid, merged_at = now()
        WHERE id = ${merged}::uuid`),
    );
    expect(await f.brand()).toEqual(before);
  });

  it('ignores cash rows and credit that names no grant', async () => {
    const f = await fixture();
    const orderId = await f.order({ createdAt: dec(10) });
    const paymentId = await f.ledger({
      kind: 'payment',
      amountVnd: 5 * M,
      orderId,
      createdAt: dec(10),
    });
    await f.ledger({
      kind: 'reversal',
      amountVnd: 5 * M,
      orderId,
      reverses: paymentId,
      reason: 'Wrong amount',
      createdAt: dec(11),
    });
    await f.credit(null, orderId, 1 * M, dec(11));
    expect(await f.brand()).toMatchObject({ ...numbers({}), byBranch: [] });
  });

  it('expires nothing for days still to come', async () => {
    const f = await fixture();
    await f.grant(10 * M, dec(11), { expiresOn: '2027-06-30' });
    expect(await f.brand('from=2099-12-31&to=2100-01-01')).toMatchObject(
      numbers({ openingVnd: 10 * M, closingVnd: 10 * M }),
    );
  });

  it('closes today on the grant balance of the customer billing', async () => {
    const f = await fixture();
    const world = {
      tenantId: f.tenantId,
      branchId: f.a,
      userId: f.owner.userId,
      kept: f.customerId,
    };
    const grantId = await rawGrant(world, { expiresOn: null, amountVnd: 10 * M });
    const orderId = await f.order({ createdAt: new Date().toISOString() });
    await rawCredit(world, { orderId, grantId, amountVnd: 3 * M });
    const today = await todayPlus(world, 0);
    const reply = await call(
      server,
      'GET',
      f.host,
      `/customers/${f.customerId}/billing`,
      f.owner.token,
    );
    expect(reply.status, reply.text).toBe(200);
    const { grantCreditVnd } = JSON.parse(reply.text) as { grantCreditVnd: number };
    expect(grantCreditVnd).toBe(7 * M);
    expect((await f.brand(`from=${today}&to=${today}`)).closingVnd).toBe(grantCreditVnd);
  });

  it('refuses a reversed or too long range and unknown keys', async () => {
    const f = await fixture();
    for (const query of [
      'from=2026-01-03&to=2026-01-02',
      'from=2026-01-01&to=2026-04-03',
      'foo=1',
    ]) {
      expect(codeOf(await f.get(f.owner.token, query)), query).toBe('400 BAD_REQUEST');
    }
  });
});
