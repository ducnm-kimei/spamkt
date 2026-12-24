// S30-04a; CLAUDE.md invariants 1, 2, 8, 11. "Dùng buổi đầu ngay" is two separate calls: POST
// package-sales, then POST walk-in on the line just sold. A refused walk-in leaves the sale as it
// was. Real HTTP, guards, spa_app and RLS; each case runs on its own day. No external service.
import type { AddressInfo } from 'node:net';
import {
  billingSummarySchema,
  customerPackageSaleSchema,
  PLAN_FEATURE_CUSTOMER_APP,
  type Permission,
  type PermissionScope,
} from '@spamkt/shared';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppointmentWalkInService } from '../../src/modules/booking/appointment-walk-in.service.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { type SignedIn, signedIn } from '../support/session-http.js';
import { fixture, json, sql, uuid, withTenant } from './appointments-write.fixture.js';

const DAY = 86_400_000;
/** Minutes from the fixture start (12:00 in Vietnam) to 23:30; the branch closes 23:00. */
const AT_2330 = 690 * 60_000;

let f: Awaited<ReturnType<typeof fixture>>;
let foreignBranch: string;
let day = 0;

const rows = <T extends Record<string, unknown>>(query: SQL) =>
  withTenant(f.tenant, async (tx) => (await tx.execute<T>(query)).rows);
const nextDay = (offsetMs = 0) => {
  day += 1;
  const at = new Date(Date.parse(f.body.startsAt) + day * DAY + offsetMs);
  Object.assign(f.app.get(AppointmentWalkInService, { strict: false }), {
    startsAt: () => Promise.resolve(at),
  });
};

function post(actor: Pick<SignedIn, 'token'>, path: string, body: unknown, key: string = uuid()) {
  const port = (f.app.getHttpServer().address() as AddressInfo).port;
  return send(port, 'POST', `write.spa.localhost:${port}`, path, {
    body: JSON.stringify(body),
    headers: { authorization: `Bearer ${actor.token}`, 'idempotency-key': key },
  });
}
const walkInBody = (itemId: string, over: Record<string, unknown> = {}) => ({
  branchId: f.branch,
  serviceId: f.service,
  customerPackageItemId: itemId,
  finish: 'complete',
  ...over,
});
const walkIn = (actor: Pick<SignedIn, 'token'>, customerId: string, body: unknown, key?: string) =>
  post(actor, `/customers/${customerId}/walk-in`, body, key);

async function sell(actor: Pick<SignedIn, 'token'>, customerId: string, paid = true) {
  const reply = await post(actor, `/customers/${customerId}/package-sales`, {
    package: {
      title: 'Package sold',
      items: [{ serviceId: f.service, sessionsIncluded: 5, priceVnd: 1_000_000 }],
    },
    sale: { branchId: f.branch, discountVnd: 0 },
    ...(paid ? { payment: { amountVnd: 400_000, method: 'cash' } } : {}),
  });
  expect(reply.status, reply.text).toBe(201);
  const sale = customerPackageSaleSchema.parse(json(reply.text));
  return sale.package.items[0]!.id;
}
async function debtOf(customerId: string) {
  const reply = await f.call('owner', 'GET', `/customers/${customerId}/billing`, undefined);
  return billingSummarySchema.parse(json(reply.text)).debtVnd;
}
async function counts() {
  const [row] = await rows<Record<string, number>>(sql`SELECT
    (SELECT count(*)::int FROM customer_packages) AS packages,
    (SELECT count(*)::int FROM customer_orders) AS orders,
    (SELECT count(*)::int FROM customer_payments) AS payments,
    (SELECT count(*)::int FROM appointments) AS appointments,
    (SELECT count(*)::int FROM customer_package_usages) AS usages,
    (SELECT count(*)::int FROM audit_logs) AS audits,
    (SELECT count(*)::int FROM outbox_events) AS outbox`);
  return row!;
}
const appointmentsOf = (customerId: string) =>
  rows<{ status: string; source: string }>(
    sql`SELECT status, source FROM appointments WHERE customer_id = ${customerId}`,
  );
const usagesOf = (customerId: string) =>
  rows<{ item: string }>(sql`SELECT u.package_item_id AS item FROM customer_package_usages u
    JOIN customer_packages p ON p.id = u.package_id WHERE p.customer_id = ${customerId}`);

async function newCustomer() {
  const id = uuid();
  await rows(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${f.tenant}, 'manual')`,
  );
  return id;
}
/** An older package of the same service that expires sooner than the sold one. */
async function olderPackage(customerId: string) {
  const id = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_packages
      (id, tenant_id, customer_id, title, expires_on, created_by, kind)
      VALUES (${id}, ${f.tenant}, ${customerId}, 'Older',
        (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30,
        ${f.actors.owner.userId}, 'sessions')`);
    await tx.execute(sql`INSERT INTO customer_package_items
      (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${uuid()}, ${f.tenant}, ${id}, ${f.service}, 5)`);
  });
}
/** A signed-in user whose only role holds `grants`; `branchId` null is chain-wide. */
async function staffWith(
  grants: Partial<Record<Permission, PermissionScope>>,
  branchId: string | null = null,
) {
  const user = await signedIn(f.tenant, 'Desk');
  const roleId = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`INSERT INTO roles (id, tenant_id, name) VALUES (${roleId}, ${f.tenant}, ${roleId})`,
    );
    for (const [key, scope] of Object.entries(grants))
      await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        VALUES (${f.tenant}, ${roleId}, ${key}, ${scope})`);
    await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
      VALUES (${uuid()}, ${f.tenant}, ${user.userId}, ${roleId}, ${branchId}::uuid)`);
  });
  return user;
}

beforeAll(async () => {
  f = await fixture();
  const planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP] });
  await insertSubscription(f.tenant, { planId, branchQuota: 3, userQuota: 10 });
  foreignBranch = await withTenant(
    f.foreignTenant,
    async (tx) => (await tx.execute<{ id: string }>(sql`SELECT id FROM branches`)).rows[0]!.id,
  );
}, 60_000);
afterAll(async () => {
  await f?.close();
});
beforeEach(() => nextDay());

describe('using the first session right after a sale', () => {
  it('charges the sold line once, even beside a package that expires sooner; debt unchanged', async () => {
    const customerId = await newCustomer();
    await olderPackage(customerId);
    const itemId = await sell(f.actors.owner, customerId);
    expect(await debtOf(customerId)).toBe(600_000);
    const reply = await walkIn(f.actors.owner, customerId, walkInBody(itemId));
    expect(reply.status, reply.text).toBe(200);
    expect(await appointmentsOf(customerId)).toEqual([{ status: 'completed', source: 'walk_in' }]);
    expect(await usagesOf(customerId)).toEqual([{ item: itemId }]);
    expect(await debtOf(customerId)).toBe(600_000);
  });

  it('a resent walk-in with the same key books and charges once', async () => {
    const [customerId, key] = [await newCustomer(), uuid()];
    const itemId = await sell(f.actors.owner, customerId);
    for (let i = 0; i < 2; i += 1) {
      const reply = await walkIn(f.actors.owner, customerId, walkInBody(itemId), key);
      expect(reply.status, reply.text).toBe(200);
    }
    expect(await appointmentsOf(customerId)).toHaveLength(1);
    expect(await usagesOf(customerId)).toEqual([{ item: itemId }]);
  });

  it('start on an unpaid sale keeps the whole debt and charges no session yet', async () => {
    const customerId = await newCustomer();
    const itemId = await sell(f.actors.owner, customerId, false);
    const reply = await walkIn(f.actors.owner, customerId, walkInBody(itemId, { finish: 'start' }));
    expect(reply.status, reply.text).toBe(200);
    expect(await debtOf(customerId)).toBe(1_000_000);
    expect(await usagesOf(customerId)).toEqual([]);
  });

  it('a walk-in outside opening hours keeps the package, order and payment', async () => {
    const customerId = await newCustomer();
    const itemId = await sell(f.actors.owner, customerId);
    nextDay(AT_2330);
    const before = await counts();
    const reply = await walkIn(f.actors.owner, customerId, walkInBody(itemId));
    expect([reply.status, json(reply.text).code]).toEqual([409, 'OUTSIDE_OPENING_HOURS']);
    expect(await counts()).toEqual(before);
    expect(await appointmentsOf(customerId)).toEqual([]);
    expect(await usagesOf(customerId)).toEqual([]);
    expect(await debtOf(customerId)).toBe(600_000);
  });

  it('a seller without appointment.approve sells, but the walk-in is 403', async () => {
    const seller = await staffWith({
      'customer.view': 'all',
      'customer.package': 'all',
      'customer.order': 'all',
      'customer.payment': 'all',
      'appointment.create': 'all',
    });
    const customerId = await newCustomer();
    const itemId = await sell(seller, customerId);
    const before = await counts();
    const reply = await walkIn(seller, customerId, walkInBody(itemId));
    expect([reply.status, json(reply.text).code]).toEqual([403, 'PERMISSION_DENIED']);
    expect(await counts()).toEqual(before);
  });

  it('a branch outside the scope or of another tenant is 404', async () => {
    const desk = await staffWith(
      {
        'customer.view': 'all',
        'customer.package': 'branch',
        'appointment.create': 'branch',
        'appointment.approve': 'branch',
      },
      f.branch,
    );
    const customerId = await newCustomer();
    const itemId = await sell(f.actors.owner, customerId);
    const before = await counts();
    for (const branchId of [f.other, foreignBranch]) {
      const reply = await walkIn(desk, customerId, walkInBody(itemId, { branchId }));
      expect([reply.status, json(reply.text).code]).toEqual([404, 'NOT_FOUND']);
    }
    expect(await counts()).toEqual(before);
  });
});
