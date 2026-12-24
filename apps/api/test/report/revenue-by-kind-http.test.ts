// S25-08a; invariants 1, 2, 7: real HTTP, RLS and numbers of the revenue report split by order
// line kind, the best sellers and the cost-gated product profit.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { revenueKindsBalanced, revenueReportSchema, type RevenueReport } from '@spamkt/shared';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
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

const DAY = 'from=2026-12-11&to=2026-12-11';
const NOON = '2026-12-11T05:00:00.000000Z';

type ItemInput =
  | { kind: 'service'; price: number }
  | { kind: 'package'; price: number }
  | { kind: 'voucher'; price: number }
  | {
      kind: 'product';
      price: number;
      quantity?: number;
      productId: string;
      cost?: number | null;
    };

async function fixture() {
  const tenantId = await createTestTenant(`Revenue kind ${uuidv7()}`);
  const host = `revenue-kind-${uuidv7()}.spa.localhost`;
  bindHost(host, tenantId);
  const [owner, manager, sale, denied, costA] = await Promise.all(
    ['Owner', 'Manager', 'Sale', 'Custom', 'CostA'].map((name) => signedIn(tenantId, name)),
  );
  const [a, b, customerId, serviceId] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    const roles = await seedSystemRoles(tx, tenantId);
    await tx.execute(sql`INSERT INTO branches(id,tenant_id,name)
      VALUES (${a},${tenantId},'Branch A'),(${b},${tenantId},'Branch B')`);
    const noReports = uuidv7();
    const reportAllCostA = uuidv7();
    await tx.execute(sql`INSERT INTO roles(id,tenant_id,name)
      VALUES (${noReports},${tenantId},'No reports'),(${reportAllCostA},${tenantId},'Report all')`);
    await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
      VALUES (${tenantId},${reportAllCostA},'report.view','all'),
             (${tenantId},${reportAllCostA},'inventory.cost_view','branch')`);
    for (const [who, role, branch] of [
      [owner!, roles.owner, null],
      [manager!, roles.manager, a],
      [sale!, roles.sale, a],
      [denied!, noReports, null],
      [costA!, reportAllCostA, a],
    ] as const) {
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${tenantId},${who.userId},${role},${branch})`);
    }
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${customerId},${tenantId},'manual','Kind customer')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${tenantId}, 'Kind service', 30, 0)`);
  });
  const product = async (name: string): Promise<string> => {
    const id = uuidv7();
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`INSERT INTO products
        (id, tenant_id, code, name, kind, base_unit, sale_price_vnd, status, created_by)
        VALUES (${id}::uuid, ${tenantId}::uuid, ${`SP-${id.slice(-12)}`}, ${name},
          'retail', 'cai', 100000, 'active', ${owner!.userId}::uuid)`),
    );
    return id;
  };
  const order = async (input: {
    branchId: string;
    items: ItemInput[];
    status?: 'active' | 'cancelled';
    createdAt?: string;
  }): Promise<{ orderId: string; itemIds: string[] }> => {
    const orderId = uuidv7();
    const cancelled = input.status === 'cancelled';
    const stamp = input.createdAt ?? NOON;
    await asOwnerTenant(tenantId, (client) =>
      client.query(
        `INSERT INTO customer_orders
          (id, tenant_id, customer_id, branch_id, status, cancel_reason, version, created_by,
           created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $9::timestamptz)`,
        [
          orderId,
          tenantId,
          customerId,
          input.branchId,
          cancelled ? 'cancelled' : 'active',
          cancelled ? 'Cancel' : null,
          cancelled ? 2 : 1,
          owner!.userId,
          stamp,
        ],
      ),
    );
    const itemIds: string[] = [];
    for (const item of input.items) {
      const id = uuidv7();
      itemIds.push(id);
      await withTenant(tenantId, async (tx) => {
        if (item.kind === 'service') {
          await tx.execute(sql`INSERT INTO customer_order_items
            (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
            VALUES (${id}, ${tenantId}, ${orderId}, 'service', ${serviceId}, ${item.price})`);
        } else if (item.kind === 'package') {
          const packageId = uuidv7();
          await tx.execute(sql`INSERT INTO customer_packages
            (id, tenant_id, customer_id, title, created_by)
            VALUES (${packageId}, ${tenantId}, ${customerId}, 'Package', ${owner!.userId})`);
          await tx.execute(sql`INSERT INTO customer_order_items
            (id, tenant_id, order_id, kind, customer_package_id, unit_price_vnd)
            VALUES (${id}, ${tenantId}, ${orderId}, 'package', ${packageId}, ${item.price})`);
        } else if (item.kind === 'voucher') {
          const voucherId = uuidv7();
          await tx.execute(sql`INSERT INTO vouchers
            (id, tenant_id, name, face_value_vnd, sale_price_vnd, created_by, updated_by)
            VALUES (${voucherId}, ${tenantId}, ${`Voucher ${voucherId}`}, ${item.price},
              ${item.price}, ${owner!.userId}, ${owner!.userId})`);
          await tx.execute(sql`INSERT INTO customer_order_items
            (id, tenant_id, order_id, kind, voucher_id, voucher_name, face_value_vnd,
             unit_price_vnd)
            VALUES (${id}, ${tenantId}, ${orderId}, 'voucher', ${voucherId}, 'Voucher line',
              ${item.price}, ${item.price})`);
        } else {
          await tx.execute(sql`INSERT INTO customer_order_items
            (id, tenant_id, order_id, kind, product_id, quantity, unit_price_vnd, cost_total_vnd)
            VALUES (${id}, ${tenantId}, ${orderId}, 'product', ${item.productId},
              ${item.quantity ?? 1}, ${item.price}, ${item.cost ?? null})`);
        }
      });
    }
    return { orderId, itemIds };
  };
  const payment = async (input: {
    branchId: string;
    amountVnd: number;
    orderId?: string | null;
    createdAt?: string;
    kind?: 'payment' | 'reversal';
    reversesPaymentId?: string;
  }): Promise<string> => {
    const id = uuidv7();
    const kind = input.kind ?? 'payment';
    await asOwnerTenant(tenantId, (client) =>
      client.query(
        `INSERT INTO customer_payments
          (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind,
           reverses_payment_id, reason, actor_user_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'cash', $7, $8, $9, $10, $11::timestamptz)`,
        [
          id,
          tenantId,
          customerId,
          input.orderId ?? null,
          input.branchId,
          input.amountVnd,
          kind,
          kind === 'reversal' ? (input.reversesPaymentId ?? null) : null,
          kind === 'reversal' ? 'Reverse' : null,
          owner!.userId,
          input.createdAt ?? NOON,
        ],
      ),
    );
    return id;
  };
  /** A balance grant row (S32-01): money given to the customer, not money collected. */
  const grant = (branchId: string, amountVnd: number) =>
    asOwnerTenant(tenantId, (client) =>
      client.query(
        `INSERT INTO customer_payments
          (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, reason, grant_source,
           actor_user_id, created_at)
         VALUES ($1, $2, $3, $4, $5, 'grant', 'grant', 'Synthetic grant', 'adjustment', $6,
           $7::timestamptz)`,
        [uuidv7(), tenantId, customerId, branchId, amountVnd, owner!.userId, NOON],
      ),
    );
  const get = (token: string, query = DAY) =>
    call(server, 'GET', host, `/reports/revenue?${query}`, token);
  const parsed = async (token: string, query = DAY): Promise<RevenueReport> => {
    const reply = await get(token, query);
    expect(reply.status, reply.text).toBe(200);
    return revenueReportSchema.parse(JSON.parse(reply.text));
  };
  return {
    tenantId,
    a,
    b,
    owner: owner!,
    manager: manager!,
    sale: sale!,
    denied: denied!,
    costA: costA!,
    product,
    order,
    payment,
    grant,
    get,
    parsed,
  };
}

const kindsOf = (r: RevenueReport) => r.byKind.map((k) => k.netVnd);

describe('revenue report by line kind', () => {
  it('splits one payment over the lines by weight and sums to the payment exactly', async () => {
    const f = await fixture();
    const p = await f.product('Serum');
    const { orderId } = await f.order({
      branchId: f.a,
      items: [
        { kind: 'service', price: 100_000 },
        { kind: 'package', price: 250_000 },
        { kind: 'product', price: 75_000, quantity: 2, productId: p, cost: 90_000 },
      ],
    });
    await f.payment({ branchId: f.a, amountVnd: 333_333, orderId });
    const report = await f.parsed(f.owner.token);
    expect(report.totalVnd).toBe(333_333);
    expect(report.unallocatedVnd).toBe(0);
    expect(kindsOf(report).reduce((x, y) => x + y, 0)).toBe(333_333);
    expect(revenueKindsBalanced(report)).toBe(true);
    expect(report.byKind.map((k) => k.kind)).toEqual(['service', 'package', 'product', 'voucher']);
  });

  it('keeps kinds balanced with two payments, a partial reversal and a full reversal of the second payment', async () => {
    const f = await fixture();
    const p = await f.product('Cream');
    const { orderId } = await f.order({
      branchId: f.a,
      items: [
        { kind: 'service', price: 100_001 },
        { kind: 'product', price: 33_333, productId: p, cost: 10_000 },
      ],
    });
    const first = await f.payment({ branchId: f.a, amountVnd: 70_001, orderId });
    const second = await f.payment({ branchId: f.a, amountVnd: 63_333, orderId });
    await f.payment({
      branchId: f.a,
      amountVnd: 20_001,
      orderId,
      kind: 'reversal',
      reversesPaymentId: first,
    });
    const partial = await f.parsed(f.owner.token);
    expect(partial.totalVnd).toBe(113_333);
    expect(revenueKindsBalanced(partial)).toBe(true);
    await f.payment({
      branchId: f.a,
      amountVnd: 63_333,
      orderId,
      kind: 'reversal',
      reversesPaymentId: second,
    });
    const final = await f.parsed(f.owner.token);
    expect(final.totalVnd).toBe(50_000);
    expect(final.unallocatedVnd).toBe(0);
    expect(revenueKindsBalanced(final)).toBe(true);
    expect(kindsOf(final).reduce((x, y) => x + y, 0)).toBe(50_000);
  });

  it('a full reversal cancels the original in every kind and in unallocated', async () => {
    const f = await fixture();
    const { orderId } = await f.order({
      branchId: f.a,
      items: [
        { kind: 'service', price: 100_000 },
        { kind: 'package', price: 100_000 },
        { kind: 'service', price: 100_000 },
      ],
    });
    const original = await f.payment({ branchId: f.a, amountVnd: 100_000, orderId });
    await f.payment({
      branchId: f.a,
      amountVnd: 100_000,
      orderId,
      kind: 'reversal',
      reversesPaymentId: original,
    });
    const report = await f.parsed(f.owner.token);
    expect(kindsOf(report)).toEqual([0, 0, 0, 0]);
    expect(report.unallocatedVnd).toBe(0);
    expect(report.totalVnd).toBe(0);
  });

  it('keeps the cash of a cancelled order in the kinds and the total', async () => {
    const f = await fixture();
    const { orderId } = await f.order({
      branchId: f.a,
      items: [{ kind: 'service', price: 200_000 }],
      status: 'cancelled',
    });
    await f.payment({ branchId: f.a, amountVnd: 200_000, orderId });
    const report = await f.parsed(f.owner.token);
    expect(kindsOf(report)).toEqual([200_000, 0, 0, 0]);
    expect(report.totalVnd).toBe(200_000);
  });

  it('puts a payment without an order, and one on an order of weight 0, in unallocated', async () => {
    const f = await fixture();
    const free = await f.order({ branchId: f.a, items: [{ kind: 'service', price: 0 }] });
    await f.payment({ branchId: f.a, amountVnd: 40_000 });
    await f.payment({ branchId: f.a, amountVnd: 10_000, orderId: free.orderId });
    const report = await f.parsed(f.owner.token);
    expect(kindsOf(report)).toEqual([0, 0, 0, 0]);
    expect(report.unallocatedVnd).toBe(50_000);
    expect(report.totalVnd).toBe(50_000);
    expect(revenueKindsBalanced(report)).toBe(true);
  });

  it('uses the same Vietnam day window as the total at the 23:59 / 00:00 boundary', async () => {
    const f = await fixture();
    const { orderId } = await f.order({
      branchId: f.a,
      items: [{ kind: 'service', price: 1_000 }],
    });
    await f.payment({
      branchId: f.a,
      amountVnd: 1_000,
      orderId,
      createdAt: '2026-12-11T16:59:59Z',
    });
    await f.payment({
      branchId: f.a,
      amountVnd: 2_000,
      orderId,
      createdAt: '2026-12-11T17:00:00Z',
    });
    const day = await f.parsed(f.owner.token);
    expect(day.totalVnd).toBe(1_000);
    expect(kindsOf(day)).toEqual([1_000, 0, 0, 0]);
    const next = await f.parsed(f.owner.token, 'from=2026-12-12&to=2026-12-12');
    expect(next.totalVnd).toBe(2_000);
    expect(kindsOf(next)).toEqual([2_000, 0, 0, 0]);
  });
});

describe('voucher order lines', () => {
  it('counts the cash of a voucher order in the voucher cell, part paid then paid in full', async () => {
    const f = await fixture();
    const { orderId } = await f.order({
      branchId: f.a,
      items: [{ kind: 'voucher', price: 7_000_000 }],
    });
    await f.payment({ branchId: f.a, amountVnd: 3_000_000, orderId });
    const part = await f.parsed(f.owner.token);
    expect(kindsOf(part)).toEqual([0, 0, 0, 3_000_000]);
    expect(part.totalVnd).toBe(3_000_000);
    expect(revenueKindsBalanced(part)).toBe(true);
    await f.payment({ branchId: f.a, amountVnd: 4_000_000, orderId });
    const full = await f.parsed(f.owner.token);
    expect(kindsOf(full)).toEqual([0, 0, 0, 7_000_000]);
    expect(full.totalVnd).toBe(7_000_000);
    expect(full.unallocatedVnd).toBe(0);
    expect(revenueKindsBalanced(full)).toBe(true);
  });

  it('a reversal brings the voucher cell back to 0', async () => {
    const f = await fixture();
    const { orderId } = await f.order({
      branchId: f.a,
      items: [{ kind: 'voucher', price: 7_000_000 }],
    });
    const original = await f.payment({ branchId: f.a, amountVnd: 7_000_000, orderId });
    await f.payment({
      branchId: f.a,
      amountVnd: 7_000_000,
      orderId,
      kind: 'reversal',
      reversesPaymentId: original,
    });
    const report = await f.parsed(f.owner.token);
    expect(kindsOf(report)).toEqual([0, 0, 0, 0]);
    expect(report.totalVnd).toBe(0);
    expect(revenueKindsBalanced(report)).toBe(true);
  });

  it('splits a mixed service and voucher order by weight with no rounding drift', async () => {
    const f = await fixture();
    const { orderId } = await f.order({
      branchId: f.a,
      items: [
        { kind: 'service', price: 1_000_000 },
        { kind: 'voucher', price: 7_000_000 },
      ],
    });
    await f.payment({ branchId: f.a, amountVnd: 8_000_000, orderId });
    const report = await f.parsed(f.owner.token);
    expect(kindsOf(report)).toEqual([1_000_000, 0, 0, 7_000_000]);
    expect(report.totalVnd).toBe(8_000_000);
    expect(revenueKindsBalanced(report)).toBe(true);
  });

  it('a balance grant changes neither the total nor any cell', async () => {
    const f = await fixture();
    const { orderId } = await f.order({
      branchId: f.a,
      items: [{ kind: 'voucher', price: 7_000_000 }],
    });
    await f.payment({ branchId: f.a, amountVnd: 7_000_000, orderId });
    await f.grant(f.a, 9_000_000);
    const report = await f.parsed(f.owner.token);
    expect(report.totalVnd).toBe(7_000_000);
    expect(kindsOf(report)).toEqual([0, 0, 0, 7_000_000]);
    expect(report.unallocatedVnd).toBe(0);
  });

  it('keeps voucher cash inside its tenant and its report scope', async () => {
    const f = await fixture();
    const g = await fixture();
    const { orderId } = await g.order({
      branchId: g.a,
      items: [{ kind: 'voucher', price: 7_000_000 }],
    });
    await g.payment({ branchId: g.a, amountVnd: 7_000_000, orderId });
    const mine = await f.parsed(f.owner.token);
    expect(mine.totalVnd).toBe(0);
    expect(kindsOf(mine)).toEqual([0, 0, 0, 0]);
    const other = await g.order({ branchId: g.b, items: [{ kind: 'voucher', price: 5_000 }] });
    await g.payment({ branchId: g.b, amountVnd: 5_000, orderId: other.orderId });
    expect(kindsOf(await g.parsed(g.manager.token))).toEqual([0, 0, 0, 7_000_000]);
    expect(codeOf(await g.get(g.denied.token))).toBe('403 PERMISSION_DENIED');
  });
});

describe('product profit', () => {
  it('is proportional to the paid share of the line', async () => {
    const f = await fixture();
    const p = await f.product('Mask');
    const { orderId } = await f.order({
      branchId: f.a,
      items: [{ kind: 'product', price: 100_000, quantity: 2, productId: p, cost: 90_000 }],
    });
    await f.payment({ branchId: f.a, amountVnd: 100_000, orderId });
    const report = await f.parsed(f.owner.token);
    expect(report.productProfit).toEqual({
      revenueWithCostVnd: 100_000,
      costVnd: 45_000,
      returnedCostVnd: 0,
      grossProfitVnd: 55_000,
      revenueWithoutCostVnd: 0,
      linesWithoutCost: 0,
    });
  });

  it('keeps a line without cost out of the profit', async () => {
    const f = await fixture();
    const p = await f.product('Lot without cost');
    const { orderId } = await f.order({
      branchId: f.a,
      items: [{ kind: 'product', price: 50_000, productId: p, cost: null }],
    });
    await f.payment({ branchId: f.a, amountVnd: 50_000, orderId });
    const report = await f.parsed(f.owner.token);
    expect(report.productProfit).toEqual({
      revenueWithCostVnd: 0,
      costVnd: 0,
      returnedCostVnd: 0,
      grossProfitVnd: 0,
      revenueWithoutCostVnd: 50_000,
      linesWithoutCost: 1,
    });
  });

  it('counts cost only for orders sold at a branch covered by cost_view (collection at A, sale at B)', async () => {
    const f = await fixture();
    const p = await f.product('Cross branch');
    const { orderId } = await f.order({
      branchId: f.b,
      items: [{ kind: 'product', price: 150_000, productId: p, cost: 90_000 }],
    });
    await f.payment({ branchId: f.a, amountVnd: 150_000, orderId });
    const hidden = {
      revenueWithCostVnd: 0,
      costVnd: 0,
      returnedCostVnd: 0,
      grossProfitVnd: 0,
      revenueWithoutCostVnd: 150_000,
      linesWithoutCost: 1,
    };
    for (const query of [DAY, `${DAY}&branchIds=${f.a}`]) {
      const reply = await f.get(f.manager.token, query);
      expect(reply.status, reply.text).toBe(200);
      expect(revenueReportSchema.parse(JSON.parse(reply.text)).productProfit).toEqual(hidden);
      expect(reply.text).not.toContain('90000');
      expect(reply.text).not.toContain('60000');
    }
    const owner = await f.parsed(f.owner.token);
    expect(owner.productProfit).toEqual({
      revenueWithCostVnd: 150_000,
      costVnd: 90_000,
      returnedCostVnd: 0,
      grossProfitVnd: 60_000,
      revenueWithoutCostVnd: 0,
      linesWithoutCost: 0,
    });
  });

  it('is present for the owner and for a manager of A scoped to A', async () => {
    const f = await fixture();
    expect((await f.parsed(f.owner.token)).productProfit).toBeDefined();
    expect((await f.parsed(f.manager.token)).productProfit).toBeDefined();
  });

  it('is absent, with no cost or profit text at all, for a user without cost_view', async () => {
    const f = await fixture();
    const p = await f.product('Hidden');
    const { orderId } = await f.order({
      branchId: f.a,
      items: [{ kind: 'product', price: 50_000, productId: p, cost: 20_000 }],
    });
    await f.payment({ branchId: f.a, amountVnd: 50_000, orderId });
    const reply = await f.get(f.sale.token);
    expect(reply.status, reply.text).toBe(200);
    expect(JSON.parse(reply.text)).not.toHaveProperty('productProfit');
    expect(reply.text.toLowerCase()).not.toContain('cost');
    expect(reply.text.toLowerCase()).not.toContain('profit');
  });

  it('needs cost_view over the whole scope: branch grant vs all-branch report', async () => {
    const f = await fixture();
    const open = await f.get(f.costA.token);
    expect(open.status, open.text).toBe(200);
    expect(JSON.parse(open.text)).not.toHaveProperty('productProfit');
    const narrowed = await f.parsed(f.costA.token, `${DAY}&branchIds=${f.a}`);
    expect(narrowed.productProfit).toBeDefined();
    const other = await f.get(f.costA.token, `${DAY}&branchIds=${f.b}`);
    expect(JSON.parse(other.text)).not.toHaveProperty('productProfit');
  });
});

describe('access and tenant isolation', () => {
  it('403 without report.view, and right after it is revoked', async () => {
    const f = await fixture();
    expect(codeOf(await f.get(f.denied.token))).toBe('403 PERMISSION_DENIED');
    expect((await f.get(f.manager.token)).status).toBe(200);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE permission_key='report.view'
        AND role_id IN (SELECT role_id FROM user_branch_roles WHERE user_id=${f.manager.userId})`),
    );
    expect(codeOf(await f.get(f.manager.token))).toBe('403 PERMISSION_DENIED');
  });

  it('answers zeros (200) for a branch outside the scope, and for scope own', async () => {
    const f = await fixture();
    const { orderId } = await f.order({
      branchId: f.b,
      items: [{ kind: 'service', price: 9_000 }],
    });
    await f.payment({ branchId: f.b, amountVnd: 9_000, orderId });
    for (const token of [f.manager.token, f.sale.token]) {
      const report = await f.parsed(token);
      expect(report.totalVnd).toBe(0);
      expect(kindsOf(report)).toEqual([0, 0, 0, 0]);
      expect(report.bestSellers).toEqual([]);
    }
    const foreign = await f.parsed(f.owner.token, `${DAY}&branchIds=${uuidv7()}`);
    expect(foreign.totalVnd).toBe(0);
    expect(foreign.bestSellers).toEqual([]);
  });

  it('shows nothing of another tenant', async () => {
    const f = await fixture();
    const g = await fixture();
    const p = await g.product('Foreign serum');
    const { orderId } = await g.order({
      branchId: g.a,
      items: [{ kind: 'product', price: 77_777, productId: p, cost: 1 }],
    });
    await g.payment({ branchId: g.a, amountVnd: 77_777, orderId });
    const reply = await f.get(f.owner.token);
    expect(reply.text).not.toContain('Foreign serum');
    const report = revenueReportSchema.parse(JSON.parse(reply.text));
    expect(report.totalVnd).toBe(0);
    expect(report.bestSellers).toEqual([]);
  });

  it('an empty tenant gives four zero kinds, no sellers and a zero profit for the owner', async () => {
    const f = await fixture();
    const report = await f.parsed(f.owner.token);
    expect(report.byKind).toEqual([
      { kind: 'service', netVnd: 0 },
      { kind: 'package', netVnd: 0 },
      { kind: 'product', netVnd: 0 },
      { kind: 'voucher', netVnd: 0 },
    ]);
    expect(report.bestSellers).toEqual([]);
    expect(report.productProfit).toEqual({
      revenueWithCostVnd: 0,
      costVnd: 0,
      returnedCostVnd: 0,
      grossProfitVnd: 0,
      revenueWithoutCostVnd: 0,
      linesWithoutCost: 0,
    });
  });
});

describe('best sellers', () => {
  it('orders by cash, then sold quantity, then name; cancelling drops the quantity only', async () => {
    const f = await fixture();
    const [alpha, beta, gamma] = await Promise.all([
      f.product('Alpha'),
      f.product('Beta'),
      f.product('Gamma'),
    ]);
    const sell = async (productId: string, price: number, quantity = 1, cancelled = false) => {
      const { orderId } = await f.order({
        branchId: f.a,
        status: cancelled ? 'cancelled' : 'active',
        items: [{ kind: 'product', price, quantity, productId, cost: 1 }],
      });
      await f.payment({ branchId: f.a, amountVnd: price * quantity, orderId });
    };
    await sell(gamma, 100_000);
    await sell(beta, 50_000, 2);
    await sell(alpha, 50_000, 2);
    await sell(alpha, 30_000, 1, true);
    const report = await f.parsed(f.owner.token);
    expect(report.bestSellers.map((s) => [s.name, s.collectedVnd, s.soldQuantity])).toEqual([
      ['Alpha', 130_000, 2],
      ['Beta', 100_000, 2],
      ['Gamma', 100_000, 1],
    ]);
    expect(JSON.stringify(report.bestSellers)).not.toContain('cost');
  });
});
