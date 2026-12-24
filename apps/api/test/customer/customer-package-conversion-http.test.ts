// S33-01b: POST /customers/:id/packages/:pid/convert and .../conversions/:uid/reverse over real HTTP,
// spa_app under RLS (V10, Q-102, Q-106; CLAUDE.md invariants 1, 2, 7, 8, 11). Sessions the customer
// has paid for become granted balance, once per version; the undo needs that balance unspent. Every
// test uses its own customer, so no two cases share a balance. No external service.
import {
  billingSummarySchema,
  customerOrderSchema,
  type CustomerPackage,
  customerPackageSaleSchema,
  customerPackageSchema,
  customerPackageUsageListSchema,
  orderReturnListSchema,
  PLAN_FEATURE_CUSTOMER_APP,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';
import { seedProduct, seedStock, seedWarehouse } from './sale-stock-fixture.js';

let w: ProfileWorld;
let ownerId: string;
let planId: string;
let barePlanId: string;
let serviceId: string;
let archivedBranch: string;
let warehouseId: string;

const PRICE = 800_000;
const VALUE = 200_000;
const REASON = 'zz-convert-reason-marker';
const ROUNDS = 5;

type Reply = { status: number; text: string };
type Sold = { customerId: string; pkg: CustomerPackage; orderId: string; paymentId: string };
type Target = Pick<Sold, 'customerId' | 'pkg'>;

const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;

/** A customer of branch B (1-1 conversation on B's Zalo), so a scope of B covers them. */
async function newCustomer(): Promise<string> {
  const id = uuidv7();
  await inTenant(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${w.ta}, 'manual')`,
  );
  await inTenant(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at)
    SELECT ${uuidv7()}::uuid, tenant_id, branch_id, channel_account_id, ${id}::uuid, 'user',
      ${`thr-${uuidv7()}`}, 'open', now(), now()
    FROM conversations WHERE id = ${w.cv.cvB}`);
  return id;
}

const ok = (reply: Reply, status = 201) => {
  expect(reply.status, reply.text).toBe(status);
  return json(reply.text);
};
const packageOf = (reply: Reply, status = 201) => customerPackageSchema.parse(ok(reply, status));

type SaleOptions = {
  customerId?: string;
  branchId?: string;
  paidVnd?: number;
  pkg?: Record<string, unknown>;
  line?: Record<string, unknown>;
};
/** A package of four sessions at 800,000 sold on one order; paid in full unless told otherwise. */
async function sell(opts: SaleOptions = {}): Promise<Sold> {
  const customerId = opts.customerId ?? (await newCustomer());
  const branchId = opts.branchId ?? w.B;
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/package-sales`, {
    package: {
      title: 'Goi cham soc',
      branchId,
      items: [{ serviceId, sessionsIncluded: 4, priceVnd: PRICE, ...opts.line }],
      ...opts.pkg,
    },
    sale: { branchId, discountVnd: 0 },
    payment: { amountVnd: opts.paidVnd ?? PRICE, method: 'cash' },
  });
  const sale = customerPackageSaleSchema.parse(ok(reply));
  return {
    customerId,
    pkg: sale.package,
    orderId: sale.order.id,
    paymentId: sale.payment!.id,
  };
}

const base = (t: Target) => `/customers/${t.customerId}/packages/${t.pkg.id}`;
const convertBody = (t: Target, over: Record<string, unknown> = {}) => ({
  branchId: w.B,
  itemId: t.pkg.items[0]!.id,
  sessions: 1,
  valuePerSessionVnd: VALUE,
  reason: REASON,
  version: t.pkg.version,
  ...over,
});
/** Converts at the version `t.pkg` was read at. */
const convert = (t: Target, over: Record<string, unknown> = {}, as: Key = 'owner') =>
  request(w, as, 'POST', `${base(t)}/convert`, convertBody(t, over));
const undo = (t: Target, usageId: string, as: Key = 'owner') =>
  request(w, as, 'POST', `${base(t)}/conversions/${usageId}/reverse`, { reason: REASON });
const current = async (t: Target) => packageOf(await request(w, 'owner', 'GET', base(t)), 200);

/** Converts, then answers the usage row that did it. */
async function converted(t: Target, over: Record<string, unknown> = {}): Promise<string> {
  packageOf(await convert(t, over));
  const [last] = (await usagesOf(t)).filter((usage) => usage.kind === 'conversion').slice(-1);
  return last!.id;
}

const pay = (
  customerId: string,
  orderId: string,
  amountVnd: number,
  method = 'cash',
): Promise<Reply> =>
  request(w, 'owner', 'POST', `/customers/${customerId}/payments`, {
    branchId: w.B,
    amountVnd,
    method,
    orderId,
  });
const reversePayment = (s: Sold) =>
  request(w, 'owner', 'POST', `/customers/${s.customerId}/payments/${s.paymentId}/reverse`, {
    reason: 'Ghi nham',
  });
const cancelOrder = (customerId: string, orderId: string, body: Record<string, unknown> = {}) =>
  request(w, 'owner', 'POST', `/customers/${customerId}/orders/${orderId}/cancel`, {
    reason: 'Khach doi y',
    ...body,
  });
async function order(customerId: string, items: Record<string, unknown>[]) {
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/orders`, {
    branchId: w.B,
    items,
  });
  return customerOrderSchema.parse(ok(reply));
}
const serviceOrder = async (customerId: string, unitPriceVnd: number) =>
  (await order(customerId, [{ kind: 'service', serviceId, unitPriceVnd }])).id;

const usagesOf = (t: Target) =>
  inTenant<{
    id: string;
    kind: string;
    sessions: number | null;
    grantId: string | null;
    reversesUsageId: string | null;
  }>(sql`SELECT id::text AS id, kind, sessions, grant_id::text AS "grantId",
      reverses_usage_id::text AS "reversesUsageId"
    FROM customer_package_usages WHERE package_id = ${t.pkg.id}::uuid ORDER BY created_at, id`);
const grantsOf = (customerId: string) =>
  inTenant<{ id: string; source: string; amount: number; closed: string | null }>(sql`
    SELECT g.id::text AS id, g.grant_source AS source, g.amount_vnd::float8 AS amount,
      g.expires_on::text AS "expiresOn", g.branch_id::text AS "branchId",
      (SELECT c.close_reason FROM customer_payments c
        WHERE c.kind = 'grant_close' AND c.grant_id = g.id) AS closed
    FROM customer_payments g WHERE g.kind = 'grant' AND g.customer_id = ${customerId}::uuid
    ORDER BY g.created_at, g.id`);
const auditsOf = (t: Target) =>
  inTenant<{ action: string; objectId: string; after: Record<string, unknown> }>(sql`
    SELECT action, object_id::text AS "objectId", after FROM audit_logs
    WHERE after->>'customerId' = ${t.customerId} ORDER BY action, id`);
const auditOf = async (t: Target, action: string) =>
  (await auditsOf(t)).filter((audit) => audit.action === action);
const summaryOf = async (customerId: string) =>
  billingSummarySchema.parse(
    ok(await request(w, 'owner', 'GET', `/customers/${customerId}/billing`), 200),
  );
/** Everything a refused or failed call must leave as it was. */
const stateOf = async (t: Target) => ({
  pkg: await inTenant(sql`SELECT status, version, updated_at::text AS "updatedAt"
    FROM customer_packages WHERE id = ${t.pkg.id}::uuid`),
  usages: await usagesOf(t),
  ledger: await inTenant(sql`SELECT id::text AS id, kind, amount_vnd::text AS amount
    FROM customer_payments WHERE customer_id = ${t.customerId}::uuid ORDER BY id`),
  orders: await inTenant(sql`SELECT id::text AS id, status, version FROM customer_orders
    WHERE customer_id = ${t.customerId}::uuid ORDER BY id`),
  audits: await auditsOf(t),
});
async function refused(t: Target, code: string, call: () => Promise<Reply>): Promise<void> {
  const before = await stateOf(t);
  expect(codeOf(await call())).toBe(code);
  expect(await stateOf(t)).toEqual(before);
}

const setPlan = (plan: string) =>
  asOwnerTenant(w.ta, (client) =>
    client.query('UPDATE subscriptions SET plan_id = $2 WHERE tenant_id = $1', [w.ta, plan]),
  );
const grantRefundAtB = () =>
  inTenant(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
    SELECT tenant_id, role_id, 'customer.refund', 'branch' FROM user_branch_roles
    WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId} AND branch_id = ${w.B}`);
const revokeRefund = () =>
  inTenant(sql`DELETE FROM role_permissions
    WHERE tenant_id = ${w.ta} AND permission_key = 'customer.refund' AND role_id IN (
      SELECT role_id FROM user_branch_roles
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId})`);
/** editB holds customer.refund at branch B while `fn` runs. */
async function withRefundAtB(fn: () => Promise<void>): Promise<void> {
  await grantRefundAtB();
  try {
    await fn();
  } finally {
    await revokeRefund();
  }
}

beforeAll(async () => {
  w = await buildProfileWorld('package-conversion');
  ownerId = w.actors.owner.userId;
  planId = await createTestPlan(3, 10, { features: ['inventory', PLAN_FEATURE_CUSTOMER_APP] });
  barePlanId = await createTestPlan(3, 10, { features: ['inventory'] });
  for (const tenantId of [w.ta, w.tb])
    await insertSubscription(tenantId, { planId, branchQuota: 3, userQuota: 10 });
  warehouseId = await seedWarehouse(w.ta, { branchId: w.B, name: 'Kho B', isDefault: true });
  [serviceId, archivedBranch] = [uuidv7(), uuidv7()];
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, 'Massage', 30, 0)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${w.ta}, ${w.B}, ${serviceId}), (${w.ta}, ${w.C}, ${serviceId})
      ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name, status, archived_at)
      VALUES (${archivedBranch}, ${w.ta}, 'Closed', 'archived', now())`);
    // editB manages packages at B; customer.refund comes and goes per test.
    await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT tenant_id, role_id, 'customer.package', 'branch' FROM user_branch_roles
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId}`);
  });
}, 60_000);

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('what a conversion writes', () => {
  it('3 of 4 sessions at 200,000: one left, one grant of 600,000 without expiry, linked to the usage', async () => {
    const s = await sell();
    const reply = await convert(s, { sessions: 3 });
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(packageOf(reply)).toMatchObject({
      id: s.pkg.id,
      status: 'active',
      version: s.pkg.version + 1,
      usedSessions: 0,
      remainingSessions: 1,
    });
    const grants = await grantsOf(s.customerId);
    expect(grants).toEqual([
      {
        id: expect.any(String),
        source: 'session_conversion',
        amount: 600_000,
        expiresOn: null,
        branchId: w.B,
        closed: null,
      },
    ]);
    const usages = await usagesOf(s);
    expect(usages).toEqual([
      {
        id: expect.any(String),
        kind: 'conversion',
        sessions: 3,
        grantId: grants[0]!.id,
        reversesUsageId: null,
      },
    ]);
    expect(await auditOf(s, 'customer.package_converted')).toEqual([
      {
        action: 'customer.package_converted',
        objectId: s.pkg.id,
        after: {
          customerId: s.customerId,
          branchId: w.B,
          itemId: s.pkg.items[0]!.id,
          usageId: usages[0]!.id,
          sessions: 3,
          valuePerSessionVnd: VALUE,
          amountVnd: 600_000,
          grantId: grants[0]!.id,
        },
      },
    ]);
    expect(await auditOf(s, 'customer.balance_granted')).toHaveLength(1);
    expect((await summaryOf(s.customerId)).grantCreditVnd).toBe(600_000);
  });

  it('every session completes the package; the undo makes it active again with no balance left', async () => {
    const s = await sell();
    const usageId = await converted(s, { sessions: 4 });
    expect(await current(s)).toMatchObject({ status: 'completed', remainingSessions: 0 });
    const reply = await undo(s, usageId.toUpperCase());
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(packageOf(reply)).toMatchObject({ status: 'active', remainingSessions: 4 });
    expect((await summaryOf(s.customerId)).creditAvailableVnd).toBe(0);
    const [grant] = await grantsOf(s.customerId);
    expect(grant!.closed).toBe('voided');
    const reversal = (await usagesOf(s)).find((usage) => usage.kind === 'conversion_reversal');
    expect(reversal).toMatchObject({ sessions: 4, grantId: null, reversesUsageId: usageId });
    expect(await auditOf(s, 'customer.package_conversion_reversed')).toEqual([
      {
        action: 'customer.package_conversion_reversed',
        objectId: s.pkg.id,
        after: {
          customerId: s.customerId,
          itemId: s.pkg.items[0]!.id,
          usageId: reversal!.id,
          reversesUsageId: usageId,
          sessions: 4,
          grantId: grant!.id,
        },
      },
    ]);
    expect(await auditOf(s, 'customer.balance_grant_closed')).toHaveLength(1);
  });

  it('a value of 0 takes the sessions without a grant, and can be undone', async () => {
    const s = await sell();
    const usageId = await converted(s, { sessions: 2, valuePerSessionVnd: 0 });
    expect(await grantsOf(s.customerId)).toEqual([]);
    expect((await auditOf(s, 'customer.package_converted'))[0]!.after).toMatchObject({
      amountVnd: 0,
      grantId: null,
    });
    expect(packageOf(await undo(s, usageId)).remainingSessions).toBe(4);
    expect((await auditOf(s, 'customer.package_conversion_reversed'))[0]!.after).toMatchObject({
      sessions: 2,
      grantId: null,
    });
  });

  it('the usage list shows the balance of each conversion, undone or worth 0 included', async () => {
    const s = await sell();
    packageOf(await undo(s, await converted(s, { sessions: 3 })));
    packageOf(
      await convert({ ...s, pkg: await current(s) }, { sessions: 1, valuePerSessionVnd: 0 }),
    );
    packageOf(
      await request(w, 'owner', 'POST', `${base(s)}/usages`, {
        itemId: s.pkg.items[0]!.id,
        reason: 'Dung tay',
      }),
    );
    const reply = await request(w, 'owner', 'GET', `${base(s)}/usages`);
    const { items } = customerPackageUsageListSchema.parse(ok(reply, 200));
    expect(items.map((usage) => [usage.kind, usage.balanceVnd])).toEqual([
      ['manual_use', null],
      ['conversion', 0],
      ['conversion_reversal', null],
      ['conversion', 600_000],
    ]);
  });

  it('leaves the revenue as it was', async () => {
    const s = await sell();
    const [day] = await inTenant<{ today: string }>(
      sql`SELECT ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS today`,
    );
    const revenue = async () =>
      ok(
        await request(w, 'owner', 'GET', `/reports/revenue?from=${day!.today}&to=${day!.today}`),
        200,
      );
    const before = await revenue();
    const usageId = await converted(s, { sessions: 4 });
    expect(await revenue()).toEqual(before);
    packageOf(await undo(s, usageId));
    expect(await revenue()).toEqual(before);
  });

  it('masks a phone in the title and the reason, and audits neither', async () => {
    const phone = '0912345678';
    const s = await sell({ pkg: { title: `Goi ${phone}` } });
    const reply = await convert(s, { reason: `Khach ${phone} doi y` });
    packageOf(reply);
    expect(reply.text).not.toContain(phone);
    const list = await request(w, 'owner', 'GET', `${base(s)}/usages`);
    const [usage] = customerPackageUsageListSchema.parse(ok(list, 200)).items;
    expect(usage!.reason).toMatch(/^Khach .+ doi y$/);
    expect(list.text).not.toContain(phone);
    const audits = JSON.stringify(await auditsOf(s));
    expect(audits).not.toContain(phone);
    expect(audits).not.toContain('doi y');
    expect(w.logs.join('')).not.toContain(phone);
  });
});

describe('permissions and scope', () => {
  it('customer.package is not enough: 403 on both routes, before the body is read', async () => {
    const s = await sell();
    const usageId = await converted(s);
    const t = { ...s, pkg: await current(s) };
    await refused(t, '403 PERMISSION_DENIED', () => convert(t, {}, 'editB'));
    await refused(t, '403 PERMISSION_DENIED', () => convert(t, { sessions: 0 }, 'editB'));
    await refused(t, '403 PERMISSION_DENIED', () => undo(t, usageId, 'editB'));
  });

  it('works with customer.refund at the branch and stops as soon as it is revoked', async () => {
    const s = await sell();
    let usageId = '';
    await withRefundAtB(async () => {
      packageOf(await convert(s, {}, 'editB'));
      usageId = (await usagesOf(s))[0]!.id;
      packageOf(await undo(s, usageId, 'editB'));
      const t = { ...s, pkg: await current(s) };
      packageOf(await convert(t, {}, 'editB'));
      usageId = (await usagesOf(s)).at(-1)!.id;
    });
    const t = { ...s, pkg: await current(s) };
    await refused(t, '403 PERMISSION_DENIED', () => convert(t, {}, 'editB'));
    await refused(t, '403 PERMISSION_DENIED', () => undo(t, usageId, 'editB'));
  });

  it('404 when customer.refund is only held at another branch', async () => {
    const s = await sell();
    const usageId = await converted(s);
    const t = { ...s, pkg: await current(s) };
    const roleId = uuidv7();
    await inTenant(sql`INSERT INTO roles (id, tenant_id, name)
      VALUES (${roleId}, ${w.ta}, ${`Refund at C ${roleId}`})`);
    await inTenant(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      VALUES (${w.ta}, ${roleId}, 'customer.refund', 'branch')`);
    await inTenant(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
      VALUES (${uuidv7()}, ${w.ta}, ${w.actors.editB.userId}, ${roleId}, ${w.C})`);
    try {
      await refused(t, '404 NOT_FOUND', () => convert(t, {}, 'editB'));
      await refused(t, '404 NOT_FOUND', () => undo(t, usageId, 'editB'));
    } finally {
      await revokeRefund();
      await inTenant(sql`DELETE FROM user_branch_roles
        WHERE tenant_id = ${w.ta} AND role_id = ${roleId}`);
    }
  });

  it('404 for a package, a granting branch or a grant outside the branch scope', async () => {
    const atC = await sell({ branchId: w.C });
    const usageAtC = await converted(atC, { branchId: w.C });
    const movedC = { ...atC, pkg: await current(atC) };
    const atB = await sell();
    // The package is of B, its grant of C.
    const grantAtC = await converted(atB, { branchId: w.C });
    const movedB = { ...atB, pkg: await current(atB) };
    await withRefundAtB(async () => {
      await refused(movedC, '404 NOT_FOUND', () => convert(movedC, {}, 'editB'));
      await refused(movedC, '404 NOT_FOUND', () => undo(movedC, usageAtC, 'editB'));
      await refused(movedB, '404 NOT_FOUND', () => convert(movedB, { branchId: w.C }, 'editB'));
      await refused(movedB, '404 NOT_FOUND', () => undo(movedB, grantAtC, 'editB'));
    });
  });

  it('404 for an undo at a package outside the branch scope, even with its grant inside', async () => {
    const atC = await sell({ branchId: w.C });
    const usageId = await converted(atC, { branchId: w.B });
    expect(await grantsOf(atC.customerId)).toMatchObject([{ branchId: w.B, closed: null }]);
    const t = { ...atC, pkg: await current(atC) };
    await withRefundAtB(() => refused(t, '404 NOT_FOUND', () => undo(t, usageId, 'editB')));
  });

  it('404, not 409, for a cancelled package outside the branch scope', async () => {
    const atC = await sell({ branchId: w.C });
    const { version } = atC.pkg;
    ok(
      await request(w, 'owner', 'POST', `${base(atC)}/cancel`, { reason: 'Khach doi y', version }),
      200,
    );
    const t = { ...atC, pkg: await current(atC) };
    // The owner sees the state error, so only the scope hides it from editB.
    await refused(t, '409 PACKAGE_NOT_ACTIVE', () => convert(t));
    await withRefundAtB(() => refused(t, '404 NOT_FOUND', () => convert(t, {}, 'editB')));
  });

  it('a package of no branch: the granting branch alone decides', async () => {
    const s = await sell({ pkg: { branchId: null } });
    expect(s.pkg.branchId).toBeNull();
    await withRefundAtB(async () => {
      await refused(s, '404 NOT_FOUND', () => convert(s, { branchId: w.C }, 'editB'));
      packageOf(await convert(s, { branchId: w.B }, 'editB'));
    });
    expect(await grantsOf(s.customerId)).toMatchObject([{ branchId: w.B, amount: VALUE }]);
  });

  it('the same 404 for another tenant, another customer, another line or usage and malformed ids', async () => {
    const s = await sell();
    const usageId = await converted(s);
    const t = { ...s, pkg: await current(s) };
    const other = await sell({ customerId: s.customerId });
    const otherUsage = await converted(other);
    const stranger = await newCustomer();
    const before = await stateOf(t);
    const at = (customerId: string, packageId = t.pkg.id): Target => ({
      customerId,
      pkg: { ...t.pkg, id: packageId },
    });
    const groups = [
      [
        await convert(t, {}, 'ownerT2'),
        await convert(at(w.k.kForeign)),
        await convert(at(stranger)),
        await convert(at('not-a-uuid')),
        await convert(at(t.customerId, 'not-a-uuid')),
        await convert(at(t.customerId, uuidv7())),
        await convert(t, { itemId: other.pkg.items[0]!.id }),
        await convert(t, { itemId: uuidv7() }),
      ],
      [
        await undo(t, usageId, 'ownerT2'),
        await undo(at(w.k.kForeign), usageId),
        await undo(at(stranger), usageId),
        await undo(at('not-a-uuid'), usageId),
        await undo(at(t.customerId, 'not-a-uuid'), usageId),
        await undo(t, otherUsage),
        await undo(t, uuidv7()),
        await undo(t, 'not-a-uuid'),
      ],
    ];
    for (const misses of groups) {
      for (const reply of misses) expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
      const bodies = misses.map((reply) => problemOf(reply.text));
      for (const body of bodies.slice(1)) expect(body).toEqual(bodies[0]);
    }
    expect(await stateOf(t)).toEqual(before);
  });

  it('a plan without the customer app answers 403 PORTAL_DISABLED on both routes', async () => {
    const s = await sell();
    const usageId = await converted(s);
    const t = { ...s, pkg: await current(s) };
    await setPlan(barePlanId);
    try {
      await refused(t, '403 PORTAL_DISABLED', () => convert(t));
      await refused(t, '403 PORTAL_DISABLED', () => undo(t, usageId));
    } finally {
      await setPlan(planId);
    }
  });
});

describe('refusals', () => {
  it.each([
    ['no session', { sessions: 0 }],
    ['a negative value', { valuePerSessionVnd: -1 }],
    ['an empty reason', { reason: ' ' }],
    ['a malformed line id', { itemId: 'x' }],
    ['an unknown field', { amountVnd: 1 }],
  ])('%s answers 400 and writes nothing', async (_name, over) => {
    const s = await sell();
    await refused(s, '400 BAD_REQUEST', () => convert(s, over));
  });

  it('more sessions than are left: 409, no grant', async () => {
    const s = await sell();
    await refused(s, '409 PACKAGE_SESSIONS_INSUFFICIENT', () => convert(s, { sessions: 5 }));
    await converted(s, { sessions: 3 });
    const t = { ...s, pkg: await current(s) };
    await refused(t, '409 PACKAGE_SESSIONS_INSUFFICIENT', () => convert(t, { sessions: 2 }));
  });

  it('a time package has no sessions to convert: 409', async () => {
    const s = await sell({
      pkg: { kind: 'time', validDays: 30 },
      line: { sessionsIncluded: null },
    });
    await refused(s, '409 PACKAGE_NOT_CONVERTIBLE', () => convert(s));
  });

  it('a cancelled package neither converts nor takes sessions back: 409', async () => {
    const s = await sell();
    const usageId = await converted(s);
    const { version } = await current(s);
    ok(
      await request(w, 'owner', 'POST', `${base(s)}/cancel`, { reason: 'Khach doi y', version }),
      200,
    );
    const t = { ...s, pkg: await current(s) };
    await refused(t, '409 PACKAGE_NOT_ACTIVE', () => convert(t));
    await refused(t, '409 PACKAGE_NOT_ACTIVE', () => undo(t, usageId));
  });

  it('a package past its last day neither converts nor takes sessions back: 409', async () => {
    const s = await sell();
    const usageId = await converted(s);
    await inTenant(sql`UPDATE customer_packages SET expires_on = '2020-01-01'
      WHERE id = ${s.pkg.id}::uuid`);
    const t = { ...s, pkg: await current(s) };
    await refused(t, '409 PACKAGE_NOT_ACTIVE', () => convert(t));
    await refused(t, '409 PACKAGE_NOT_ACTIVE', () => undo(t, usageId));
  });

  it.each([VALUE, 0])('an archived granting branch: 422 at a value of %i', async (value) => {
    const s = await sell();
    await refused(s, '422 BRANCH_UNAVAILABLE', () =>
      convert(s, { branchId: archivedBranch, valuePerSessionVnd: value }),
    );
  });

  it('the same body again: 409 VERSION_CONFLICT, still one grant', async () => {
    const s = await sell();
    packageOf(await convert(s));
    await refused(s, '409 VERSION_CONFLICT', () => convert(s));
    expect(await grantsOf(s.customerId)).toHaveLength(1);
  });

  it('two requests at once: one 201, one 409, one grant', async () => {
    const s = await sell();
    const replies = await Promise.all([convert(s), convert(s)]);
    expect(replies.map(codeOf).sort()).toEqual(['201', '409 VERSION_CONFLICT']);
    expect(await grantsOf(s.customerId)).toHaveLength(1);
    expect((await current(s)).remainingSessions).toBe(3);
  });

  it('undoes a conversion once, and never a use', async () => {
    const s = await sell();
    const usageId = await converted(s);
    packageOf(await undo(s, usageId));
    await refused(s, '409 PACKAGE_USAGE_ALREADY_REVERSED', () => undo(s, usageId));
    packageOf(
      await request(w, 'owner', 'POST', `${base(s)}/usages`, {
        itemId: s.pkg.items[0]!.id,
        reason: 'Dung tay',
      }),
    );
    const used = (await usagesOf(s)).find((usage) => usage.kind === 'manual_use')!;
    await refused(s, '409 PACKAGE_USAGE_NOT_REVERSIBLE', () => undo(s, used.id));
  });

  it('keeps a conversion whose balance was spent, down to 1 dong, until that order is cancelled', async () => {
    const s = await sell();
    const usageId = await converted(s);
    const orderId = await serviceOrder(s.customerId, 50_000);
    ok(await pay(s.customerId, orderId, 1, 'credit'));
    await refused(s, '409 PACKAGE_CONVERSION_BALANCE_USED', () => undo(s, usageId));
    ok(await cancelOrder(s.customerId, orderId), 200);
    expect(packageOf(await undo(s, usageId)).remainingSessions).toBe(4);
    expect((await summaryOf(s.customerId)).grantCreditVnd).toBe(0);
  });
});

describe('only sessions the customer has paid for (Q-106)', () => {
  const unpaid = async (t: Target) => {
    for (const valuePerSessionVnd of [VALUE, 0])
      await refused(t, '409 PACKAGE_ORDER_UNPAID', () => convert(t, { valuePerSessionVnd }));
  };
  /** A package given by hand, on no order. */
  const byHand = async (customerId: string): Promise<Target> => ({
    customerId,
    pkg: packageOf(
      await request(w, 'owner', 'POST', `/customers/${customerId}/packages`, {
        title: 'Goi tay',
        branchId: w.B,
        items: [{ serviceId, sessionsIncluded: 4 }],
      }),
    ),
  });

  it('refuses an order short of 1 dong, then converts once it is paid', async () => {
    const s = await sell({ paidVnd: PRICE - 1 });
    await unpaid(s);
    ok(await pay(s.customerId, s.orderId, 1));
    packageOf(await convert(s));
  });

  it('refuses once the payment was reversed', async () => {
    const s = await sell();
    ok(await reversePayment(s));
    await unpaid(s);
  });

  it('refuses a package whose order was cancelled', async () => {
    const s = await sell();
    ok(await cancelOrder(s.customerId, s.orderId), 200);
    await unpaid({ ...s, pkg: await current(s) });
  });

  it('refuses a package on no order, and converts it after an order for it is paid', async () => {
    const t = await byHand(await newCustomer());
    await unpaid(t);
    const sold = await order(t.customerId, [
      { kind: 'package', customerPackageId: t.pkg.id, unitPriceVnd: PRICE },
    ]);
    ok(await pay(t.customerId, sold.id, PRICE));
    packageOf(await convert({ ...t, pkg: await current(t) }));
  });

  it.each([{}, { reversePayments: true }])(
    'keeps the order (cancel %o) until the conversion is undone',
    async (body) => {
      const s = await sell();
      const usageId = await converted(s);
      await refused(s, '409 ORDER_NOT_EDITABLE', () => cancelOrder(s.customerId, s.orderId, body));
      packageOf(await undo(s, usageId));
      ok(await cancelOrder(s.customerId, s.orderId, body), 200);
    },
  );

  it.each([VALUE, 0])(
    'the order says a conversion at %i blocks its cancel, until it is undone',
    async (valuePerSessionVnd) => {
      const s = await sell();
      const blockedBy = async () => {
        const path = `/customers/${s.customerId}/orders/${s.orderId}/returns`;
        const list = orderReturnListSchema.parse(ok(await request(w, 'owner', 'GET', path), 200));
        expect(list).toMatchObject({ returned: [], items: [] });
        return list.cancelBlockedBy;
      };
      expect(await blockedBy()).toBeNull();
      const usageId = await converted(s, { valuePerSessionVnd });
      expect(await blockedBy()).toBe('converted');
      packageOf(await undo(s, usageId));
      expect(await blockedBy()).toBeNull();
    },
  );

  it('an order of a product and a package: a return and a conversion in either order', async () => {
    for (const returnFirst of [true, false]) {
      const t = await byHand(await newCustomer());
      const productId = await seedProduct(w.ta, ownerId);
      await seedStock(w.ta, ownerId, {
        warehouseId,
        productId,
        lots: [{ lotCode: 'L1', quantity: '3' }],
      });
      const sold = await order(t.customerId, [
        { kind: 'product', productId, quantity: 1, unitPriceVnd: 100_000 },
        { kind: 'package', customerPackageId: t.pkg.id, unitPriceVnd: PRICE },
      ]);
      ok(await pay(t.customerId, sold.id, PRICE + 100_000));
      const itemOf = (kind: string) => sold.items.find((item) => item.kind === kind)!.id;
      const giveBack = (line: Record<string, unknown>) =>
        request(
          w,
          'owner',
          'POST',
          `/customers/${t.customerId}/orders/${sold.id}/returns`,
          { reason: 'Doi y', lines: [{ quantity: 1, valueVnd: 50_000, ...line }] },
          [['idempotency-key', `ret-${uuidv7()}`]],
        );
      const target = { ...t, pkg: await current(t) };
      const steps = [
        async () => ok(await giveBack({ orderItemId: itemOf('product'), handling: 'restock' })),
        async () => packageOf(await convert(target)),
      ];
      for (const step of returnFirst ? steps : steps.reverse()) await step();
      expect((await grantsOf(t.customerId)).map((grant) => grant.source).sort()).toEqual([
        'product_return',
        'session_conversion',
      ]);
      await refused(t, '422 RETURN_ITEM_NOT_RETURNABLE', () =>
        giveBack({ orderItemId: itemOf('package') }),
      );
    }
  });
});

describe('one transaction', () => {
  /** Runs `call` while recording `action` fails. */
  async function failing(action: string, call: () => Promise<Reply>): Promise<Reply> {
    const writer = w.server.app.get(AuditWriter);
    const record = writer.record.bind(writer);
    const spy = vi
      .spyOn(writer, 'record')
      .mockImplementation((tx, entry) =>
        entry.action === action ? Promise.reject(new Error('INJECTED')) : record(tx, entry),
      );
    try {
      return await call();
    } finally {
      spy.mockRestore();
    }
  }

  it.each(['customer.balance_granted', 'customer.package_converted'])(
    'a conversion leaves nothing behind when recording %s fails',
    async (action) => {
      const s = await sell();
      await refused(s, '500 INTERNAL_ERROR', () => failing(action, () => convert(s)));
    },
  );

  it.each(['customer.balance_grant_closed', 'customer.package_conversion_reversed'])(
    'an undo leaves nothing behind when recording %s fails',
    async (action) => {
      const s = await sell();
      const usageId = await converted(s);
      await refused(s, '500 INTERNAL_ERROR', () => failing(action, () => undo(s, usageId)));
    },
  );
});

describe('races: exactly one side wins, without a deadlock', () => {
  it('a conversion and a cancel of its order', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const s = await sell();
      const replies = await Promise.all([convert(s), cancelOrder(s.customerId, s.orderId)]);
      const outcome = replies.map(codeOf);
      expect([
        ['201', '409 ORDER_NOT_EDITABLE'],
        ['409 PACKAGE_ORDER_UNPAID', '200'],
      ]).toContainEqual(outcome);
      expect(await grantsOf(s.customerId)).toHaveLength(outcome[0] === '201' ? 1 : 0);
    }
  }, 60_000);

  it('a conversion and a reversal of the payment', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const s = await sell();
      const outcome = (await Promise.all([convert(s), reversePayment(s)])).map(codeOf);
      expect([
        ['201', '409 PAYMENT_NOT_REVERSIBLE'],
        ['409 PACKAGE_ORDER_UNPAID', '201'],
      ]).toContainEqual(outcome);
      expect(await grantsOf(s.customerId)).toHaveLength(outcome[0] === '201' ? 1 : 0);
    }
  }, 60_000);

  it('an undo and a spend of its balance', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const s = await sell();
      const usageId = await converted(s);
      const orderId = await serviceOrder(s.customerId, VALUE);
      const outcome = (
        await Promise.all([undo(s, usageId), pay(s.customerId, orderId, VALUE, 'credit')])
      ).map(codeOf);
      expect([
        ['201', '422 CREDIT_INSUFFICIENT'],
        ['409 PACKAGE_CONVERSION_BALANCE_USED', '201'],
      ]).toContainEqual(outcome);
      const [grant] = await grantsOf(s.customerId);
      expect(grant!.closed).toBe(outcome[0] === '201' ? 'voided' : null);
    }
  }, 60_000);
});
