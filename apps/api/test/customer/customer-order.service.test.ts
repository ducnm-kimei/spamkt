// S19-03a: create/cancel/list customer orders through CustomerOrderService against real spa_app/RLS
// in withTenant. Covers scoped permissions (403/404), tenant isolation, merged lineage, 422/409
// refusals, phone masking, same-transaction audit/outbox and rollback when audit fails.
import { maskPhonesInText } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { CustomerOrderService } from '../../src/modules/customer/billing/customer-order.service.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { buildProfileWorld, type Key, type ProfileWorld } from './customer-profile-fixture.js';
import { saleRowsOf, seedStock, seedWarehouse } from './sale-stock-fixture.js';

let w: ProfileWorld;
let service: CustomerOrderService;
let serviceId: string;
let archivedServiceId: string;
let archivedBranchId: string;

type Counts = { orders: number; items: number; audits: number; outbox: number };
type AuditRow = {
  id: string;
  outbox_event_id: string;
  action: string;
  actor_kind: string;
  actor_id: string;
  object_type: string;
  object_id: string;
  before: unknown;
  after: unknown;
};
type OutboxRow = {
  id: string;
  event_type: string;
  payload_version: number;
  payload: unknown;
};
type OrderRow = { status: string; version: number; cancel_reason: string | null };

const actorOf = (key: Key, tenantId = w.ta) => ({
  tenantId,
  userId: w.actors[key].userId,
});
const serviceItem = (unitPriceVnd: number) => ({
  kind: 'service' as const,
  serviceId,
  unitPriceVnd,
});
const orderBody = (overrides: { branchId?: string; items?: unknown[] } = {}) => ({
  branchId: w.B,
  items: [serviceItem(100_000)],
  ...overrides,
});

async function failure(run: () => Promise<unknown>): Promise<AppException> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(AppException);
    if (!(error instanceof AppException)) throw error;
    return error;
  }
  throw new Error('EXPECTED_FAILURE');
}

async function expectFailure(run: () => Promise<unknown>, status: number, code: string) {
  const error = await failure(run);
  expect(error.getStatus()).toBe(status);
  expect(error.code).toBe(code);
}

async function query<T extends Record<string, unknown>>(statement: SQL) {
  return withTenant(w.ta, async (tx) => (await tx.execute<T>(statement)).rows);
}

async function counts(): Promise<Counts> {
  const [row] = await query<Counts>(sql`SELECT
    (SELECT count(*)::int FROM customer_orders) AS "orders",
    (SELECT count(*)::int FROM customer_order_items) AS "items",
    (SELECT count(*)::int FROM audit_logs) AS "audits",
    (SELECT count(*)::int FROM outbox_events) AS "outbox"`);
  return row!;
}

beforeAll(async () => {
  w = await buildProfileWorld('customer-order');
  service = new CustomerOrderService(new AuditWriter());
  serviceId = uuidv7();
  archivedServiceId = uuidv7();
  archivedBranchId = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, ${`Order service ${serviceId}`}, 30, 0)`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes,
        cleanup_minutes, status, archived_at)
      VALUES (${archivedServiceId}, ${w.ta}, ${`Archived ${archivedServiceId}`}, 30, 0,
        'archived', now())`);
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name, status, archived_at)
      VALUES (${archivedBranchId}, ${w.ta}, ${`Archived branch ${archivedBranchId}`},
        'archived', now())`);
    await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT tenant_id, role_id, 'customer.order', 'branch'
      FROM user_branch_roles
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId}`);
  });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('CustomerOrderService', () => {
  it.each(['owner', 'mgrB'] as const)(
    '%s creates and cancels an order (versions 1 then 2, total = sum)',
    async (key) => {
      const created = await service.create(actorOf(key), w.k.kB, {
        branchId: w.B,
        items: [serviceItem(150_000), serviceItem(50_000)],
      });
      expect(created.status).toBe('active');
      expect(created.version).toBe(1);
      expect(created.cancelReason).toBeNull();
      expect(created.totalVnd).toBe(200_000);
      expect(created.items).toHaveLength(2);
      expect(created.branchId).toBe(w.B);
      expect(created.createdBy).toBe(w.actors[key].userId);

      const cancelled = await service.cancel(actorOf(key), w.k.kB, created.id, {
        reason: 'Customer request',
      });
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.version).toBe(2);
      expect(cancelled.cancelReason).toBe('Customer request');
      expect(cancelled.totalVnd).toBe(200_000);
    },
  );

  it('lets saleB create and cancel on the assigned kSale, but not on kB', async () => {
    const created = await service.create(actorOf('saleB'), w.k.kSale, orderBody());
    expect(created.status).toBe('active');
    const cancelled = await service.cancel(actorOf('saleB'), w.k.kSale, created.id, {
      reason: 'Done',
    });
    expect(cancelled.version).toBe(2);
    expect(cancelled.status).toBe('cancelled');

    await expectFailure(
      () => service.create(actorOf('saleB'), w.k.kB, orderBody()),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () => service.cancel(actorOf('saleB'), w.k.kB, created.id, { reason: 'Nope' }),
      404,
      'NOT_FOUND',
    );
  });

  it.each(['ktvB', 'doctor'] as const)('%s cannot create or cancel (403)', async (key) => {
    await expectFailure(
      () => service.create(actorOf(key), w.k.kB, orderBody()),
      403,
      'PERMISSION_DENIED',
    );
    await expectFailure(
      () => service.cancel(actorOf(key), w.k.kB, uuidv7(), { reason: 'Nope' }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('lets ktvB list the assigned kB, but gets 404 for kC', async () => {
    const listed = await service.list(actorOf('ktvB'), w.k.kB, { limit: 10 });
    expect(Array.isArray(listed.items)).toBe(true);
    await expectFailure(
      () => service.list(actorOf('ktvB'), w.k.kC, { limit: 10 }),
      404,
      'NOT_FOUND',
    );
  });

  it('editB (branch) creates only for kB at branch B', async () => {
    const ok = await service.create(actorOf('editB'), w.k.kB, {
      branchId: w.B,
      items: [serviceItem(100_000)],
    });
    expect(ok.branchId).toBe(w.B);
    await expectFailure(
      () =>
        service.create(actorOf('editB'), w.k.kB, {
          branchId: w.C,
          items: [serviceItem(100_000)],
        }),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        service.create(actorOf('editB'), w.k.kC, {
          branchId: w.B,
          items: [serviceItem(100_000)],
        }),
      404,
      'NOT_FOUND',
    );
  });

  it('returns 404 for tenant A ids from tenant B, kForeign and bad customer ids', async () => {
    const orderInA = await service.create(actorOf('owner'), w.k.kB, orderBody());
    const foreignActor = actorOf('ownerT2', w.tb);
    await expectFailure(() => service.create(foreignActor, w.k.kB, orderBody()), 404, 'NOT_FOUND');
    await expectFailure(() => service.list(foreignActor, w.k.kB, {}), 404, 'NOT_FOUND');
    await expectFailure(
      () => service.cancel(foreignActor, w.k.kB, orderInA.id, { reason: 'Nope' }),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () => service.create(actorOf('owner'), w.k.kForeign, orderBody()),
      404,
      'NOT_FOUND',
    );
    await expectFailure(() => service.list(actorOf('owner'), w.k.kForeign, {}), 404, 'NOT_FOUND');
    await expectFailure(
      () => service.cancel(actorOf('owner'), w.k.kForeign, orderInA.id, { reason: 'Nope' }),
      404,
      'NOT_FOUND',
    );
    for (const bad of ['bad', uuidv7()]) {
      await expectFailure(
        () => service.create(actorOf('owner'), bad, orderBody()),
        404,
        'NOT_FOUND',
      );
      await expectFailure(() => service.list(actorOf('owner'), bad, {}), 404, 'NOT_FOUND');
    }
  });

  it('kMerged follows to kB for create, list and cancel', async () => {
    const created = await service.create(actorOf('owner'), w.k.kMerged, orderBody());
    const [row] = await query<{ customer_id: string }>(
      sql`SELECT customer_id FROM customer_orders WHERE id = ${created.id}`,
    );
    expect(row?.customer_id).toBe(w.k.kB);
    const viaMerged = await service.list(actorOf('owner'), w.k.kMerged, { limit: 50 });
    expect(viaMerged.items.map((order) => order.id)).toContain(created.id);
    const viaKept = await service.list(actorOf('owner'), w.k.kB, { limit: 50 });
    expect(viaKept.items.map((order) => order.id)).toContain(created.id);
    const cancelled = await service.cancel(actorOf('owner'), w.k.kMerged, created.id, {
      reason: 'Merged cancel',
    });
    expect(cancelled.version).toBe(2);
    expect(cancelled.status).toBe('cancelled');
  });

  it('rejects invalid bodies and queries with 400, but permissions win over validation', async () => {
    const twentyOne = Array.from({ length: 21 }, () => serviceItem(1_000));
    for (const body of [
      { branchId: w.B, items: [] },
      { branchId: w.B, items: twentyOne },
      { branchId: w.B, items: [serviceItem(1_000)], extra: true },
      { branchId: 'bad', items: [serviceItem(1_000)] },
      {},
      null,
    ]) {
      await expectFailure(() => service.create(actorOf('owner'), w.k.kB, body), 400, 'BAD_REQUEST');
    }
    await expectFailure(
      () => service.cancel(actorOf('owner'), w.k.kB, uuidv7(), { reason: '   ' }),
      400,
      'BAD_REQUEST',
    );
    await expectFailure(
      () => service.cancel(actorOf('owner'), w.k.kB, uuidv7(), { reason: 'ok', extra: 1 }),
      400,
      'BAD_REQUEST',
    );
    for (const invalidQuery of [{ limit: 0 }, { limit: 51 }, { limit: 'x' }, { extra: true }]) {
      await expectFailure(
        () => service.list(actorOf('owner'), w.k.kB, invalidQuery),
        400,
        'BAD_REQUEST',
      );
    }
    const badBody = { branchId: 'bad', items: [] };
    await expectFailure(
      () => service.create(actorOf('ktvB'), w.k.kB, badBody),
      403,
      'PERMISSION_DENIED',
    );
    await expectFailure(
      () => service.cancel(actorOf('ktvB'), w.k.kB, 'bad', { reason: '   ' }),
      403,
      'PERMISSION_DENIED',
    );
    await expectFailure(
      () => service.list(actorOf('chatOnly'), w.k.kB, { limit: 0 }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('maps repo refusals to 422 codes and writes nothing', async () => {
    const before = await counts();
    const cases: [unknown, number, string][] = [
      [
        {
          branchId: w.B,
          items: [{ kind: 'package', customerPackageId: uuidv7(), unitPriceVnd: 100_000 }],
        },
        422,
        'ORDER_CUSTOMER_MISMATCH',
      ],
      [
        {
          branchId: w.B,
          items: [{ kind: 'service', serviceId: archivedServiceId, unitPriceVnd: 1_000 }],
        },
        422,
        'ORDER_SERVICE_UNAVAILABLE',
      ],
      [
        {
          branchId: w.B,
          items: [{ kind: 'service', serviceId: uuidv7(), unitPriceVnd: 1_000 }],
        },
        422,
        'ORDER_SERVICE_UNAVAILABLE',
      ],
      [{ branchId: archivedBranchId, items: [serviceItem(1_000)] }, 422, 'BRANCH_UNAVAILABLE'],
      [{ branchId: uuidv7(), items: [serviceItem(1_000)] }, 422, 'BRANCH_UNAVAILABLE'],
    ];
    for (const [body, status, code] of cases) {
      await expectFailure(() => service.create(actorOf('owner'), w.k.kB, body), status, code);
    }
    expect(await counts()).toEqual(before);
  });

  it('refuses a second cancel with 409 ORDER_NOT_EDITABLE', async () => {
    const created = await service.create(actorOf('owner'), w.k.kB, orderBody());
    const first = await service.cancel(actorOf('owner'), w.k.kB, created.id, {
      reason: 'First',
    });
    expect(first.status).toBe('cancelled');
    await expectFailure(
      () => service.cancel(actorOf('owner'), w.k.kB, created.id, { reason: 'Second' }),
      409,
      'ORDER_NOT_EDITABLE',
    );
    const [row] = await query<OrderRow>(
      sql`SELECT status, version, cancel_reason FROM customer_orders WHERE id = ${created.id}`,
    );
    expect(row).toEqual({ status: 'cancelled', version: 2, cancel_reason: 'First' });
  });

  it('returns 404 for unknown, malformed or another customer order ids', async () => {
    const other = await service.create(actorOf('owner'), w.k.kC, orderBody({ branchId: w.C }));
    for (const orderId of [uuidv7(), 'bad', other.id]) {
      await expectFailure(
        () => service.cancel(actorOf('owner'), w.k.kB, orderId, { reason: 'Nope' }),
        404,
        'NOT_FOUND',
      );
    }
  });

  it('stores the raw cancel reason and returns it masked in responses and lists', async () => {
    const raw = 'Goi 0912345678';
    const created = await service.create(actorOf('owner'), w.k.kB, orderBody());
    const cancelled = await service.cancel(actorOf('owner'), w.k.kB, created.id, { reason: raw });
    const masked = maskPhonesInText(raw);
    expect(masked).not.toContain('0912345678');
    expect(cancelled.cancelReason).toBe(masked);
    expect(JSON.stringify(cancelled)).not.toContain('0912345678');
    const [row] = await query<{ cancel_reason: string }>(
      sql`SELECT cancel_reason FROM customer_orders WHERE id = ${created.id}`,
    );
    expect(row?.cancel_reason).toBe(raw);
    const listed = await service.list(actorOf('owner'), w.k.kB, { limit: 50 });
    const item = listed.items.find((order) => order.id === created.id);
    expect(item?.cancelReason).toBe(masked);
    expect(JSON.stringify(listed)).not.toContain('0912345678');
  });

  it('writes one audit and outbox row per create/cancel with exact payloads and no reason', async () => {
    const reason = 'Goi 0912345678';
    const before = await counts();
    const created = await service.create(actorOf('owner'), w.k.kB, {
      branchId: w.B,
      items: [serviceItem(100_000), serviceItem(200_000)],
    });
    const afterCreate = await counts();
    expect(afterCreate.audits - before.audits).toBe(1);
    expect(afterCreate.outbox - before.outbox).toBe(1);
    await service.cancel(actorOf('owner'), w.k.kB, created.id, { reason });
    const afterCancel = await counts();
    expect(afterCancel.audits - afterCreate.audits).toBe(1);
    expect(afterCancel.outbox - afterCreate.outbox).toBe(1);

    const createdAudits = await query<AuditRow>(
      sql`SELECT id, outbox_event_id, action, actor_kind, actor_id, object_type, object_id,
          before, after FROM audit_logs
        WHERE object_id = ${created.id} AND action = 'customer.order_created'`,
    );
    expect(createdAudits).toHaveLength(1);
    const createdAudit = createdAudits[0]!;
    expect(createdAudit).toMatchObject({
      action: 'customer.order_created',
      actor_kind: 'user',
      actor_id: w.actors.owner.userId,
      object_type: 'customer_order',
      object_id: created.id,
    });
    expect(createdAudit.before).toBeNull();
    expect(createdAudit.after).toEqual({
      customerId: w.k.kB,
      branchId: w.B,
      itemCount: 2,
      totalVnd: 300_000,
    });

    const cancelledAudits = await query<AuditRow>(
      sql`SELECT id, outbox_event_id, action, actor_kind, actor_id, object_type, object_id,
          before, after FROM audit_logs
        WHERE object_id = ${created.id} AND action = 'customer.order_cancelled'`,
    );
    expect(cancelledAudits).toHaveLength(1);
    const cancelledAudit = cancelledAudits[0]!;
    expect(cancelledAudit).toMatchObject({
      action: 'customer.order_cancelled',
      actor_kind: 'user',
      actor_id: w.actors.owner.userId,
      object_type: 'customer_order',
      object_id: created.id,
    });
    expect(cancelledAudit.before).toEqual({ status: 'active' });
    expect(cancelledAudit.after).toEqual({
      status: 'cancelled',
      customerId: w.k.kB,
      itemCount: 2,
      totalVnd: 300_000,
    });
    for (const audit of [createdAudit, cancelledAudit]) {
      expect(JSON.stringify(audit)).not.toContain('0912345678');
      expect(JSON.stringify(audit)).not.toContain('Goi');
    }

    const createdEvents = await query<OutboxRow>(
      sql`SELECT id, event_type, payload_version, payload FROM outbox_events
        WHERE id = ${createdAudit.outbox_event_id}`,
    );
    expect(createdEvents).toHaveLength(1);
    expect(createdEvents[0]).toMatchObject({
      event_type: 'audit.customer.order_created',
      payload_version: 1,
    });
    expect(createdEvents[0]!.payload).toEqual({
      action: 'customer.order_created',
      actor: { kind: 'user', id: w.actors.owner.userId },
      object: { type: 'customer_order', id: created.id },
      before: null,
      after: {
        customerId: w.k.kB,
        branchId: w.B,
        itemCount: 2,
        totalVnd: 300_000,
      },
    });

    const cancelledEvents = await query<OutboxRow>(
      sql`SELECT id, event_type, payload_version, payload FROM outbox_events
        WHERE id = ${cancelledAudit.outbox_event_id}`,
    );
    expect(cancelledEvents).toHaveLength(1);
    expect(cancelledEvents[0]).toMatchObject({
      event_type: 'audit.customer.order_cancelled',
      payload_version: 1,
    });
    expect(cancelledEvents[0]!.payload).toEqual({
      action: 'customer.order_cancelled',
      actor: { kind: 'user', id: w.actors.owner.userId },
      object: { type: 'customer_order', id: created.id },
      before: { status: 'active' },
      after: {
        status: 'cancelled',
        customerId: w.k.kB,
        itemCount: 2,
        totalVnd: 300_000,
      },
    });
    for (const event of [...createdEvents, ...cancelledEvents]) {
      expect(JSON.stringify(event.payload)).not.toContain('0912345678');
      expect(JSON.stringify(event.payload)).not.toContain('Goi');
    }
  });

  it('rolls back the order write when the audit writer records the call then throws', async () => {
    let attempts = 0;
    const failing = {
      record: async (): Promise<never> => {
        attempts += 1;
        throw new Error('AUDIT_STUB');
      },
    } as unknown as AuditWriter;
    const failingService = new CustomerOrderService(failing);

    const beforeCreate = await counts();
    await expect(failingService.create(actorOf('owner'), w.k.kB, orderBody())).rejects.toThrow(
      'AUDIT_STUB',
    );
    expect(attempts).toBe(1);
    expect(await counts()).toEqual(beforeCreate);

    const created = await service.create(actorOf('owner'), w.k.kB, orderBody());
    const beforeCancel = await counts();
    await expect(
      failingService.cancel(actorOf('owner'), w.k.kB, created.id, { reason: 'Rollback' }),
    ).rejects.toThrow('AUDIT_STUB');
    expect(attempts).toBe(2);
    expect(await counts()).toEqual(beforeCancel);
    const [row] = await query<OrderRow>(
      sql`SELECT status, version, cancel_reason FROM customer_orders WHERE id = ${created.id}`,
    );
    expect(row).toEqual({ status: 'active', version: 1, cancel_reason: null });
  });

  it('lists newest first with a cursor, includes cancelled orders and rejects a bad cursor', async () => {
    const customerId = uuidv7();
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
        VALUES (${customerId}, ${w.ta}, 'manual')`),
    );
    const orderIds: string[] = [];
    for (const price of [100_000, 200_000, 300_000]) {
      const order = await service.create(actorOf('owner'), customerId, {
        branchId: w.B,
        items: [serviceItem(price)],
      });
      orderIds.push(order.id);
    }
    await service.cancel(actorOf('owner'), customerId, orderIds[1]!, { reason: 'Cancel middle' });

    const all = await service.list(actorOf('owner'), customerId, { limit: 50 });
    expect(all.items).toHaveLength(3);
    expect(all.nextCursor).toBeNull();
    const expected = [...all.items].sort((a, b) =>
      a.createdAt === b.createdAt
        ? b.id.localeCompare(a.id)
        : b.createdAt.localeCompare(a.createdAt),
    );
    expect(all.items.map((item) => item.id)).toEqual(expected.map((item) => item.id));
    expect(all.items.find((item) => item.id === orderIds[1])?.status).toBe('cancelled');

    const first = await service.list(actorOf('owner'), customerId, { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await service.list(actorOf('owner'), customerId, {
      cursor: first.nextCursor!,
      limit: 2,
    });
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((item) => item.id)).toEqual(
      all.items.map((item) => item.id),
    );

    await expectFailure(
      () => service.list(actorOf('owner'), customerId, { cursor: 'not-a-cursor' }),
      400,
      'BAD_REQUEST',
    );
  });

  it('denies saleB create after customer.order is deleted (403)', async () => {
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions
        WHERE tenant_id = ${w.ta} AND permission_key = 'customer.order'
          AND role_id = (
            SELECT role_id FROM user_branch_roles
            WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.saleB.userId}
          )`),
    );
    await expectFailure(
      () => service.create(actorOf('saleB'), w.k.kSale, orderBody()),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('CustomerOrderService package lines (S20-03a)', () => {
  it('masks a phone inside the package title in the answer', async () => {
    const packageId = uuidv7();
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
        VALUES (${packageId}, ${w.ta}, ${w.k.kB}, 'Combo 0912345678', ${w.actors.owner.userId})`),
    );
    const created = await service.create(actorOf('owner'), w.k.kB, {
      branchId: w.B,
      items: [{ kind: 'package', customerPackageId: packageId, unitPriceVnd: 100_000 }],
    });
    expect(created.items[0]!.packageTitle).toBe(maskPhonesInText('Combo 0912345678'));
    expect(created.items[0]!.packageTitle).not.toContain('0912345678');
    await expectFailure(
      () =>
        service.create(actorOf('owner'), w.k.kB, {
          branchId: w.B,
          items: [{ kind: 'package', customerPackageId: packageId, unitPriceVnd: 100_000 }],
        }),
      409,
      'ORDER_PACKAGE_ALREADY_SOLD',
    );
  });
});

describe('CustomerOrderService product lines (S25-02c)', () => {
  let productId: string;
  let warehouseId: string;

  beforeAll(async () => {
    productId = uuidv7();
    const planId = await createTestPlan(3, 10, { features: ['inventory'] });
    await insertSubscription(w.ta, { planId, branchQuota: 3, userQuota: 10 });
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
        VALUES (${productId}, ${w.ta}, ${`R-${productId.slice(-12)}`}, 'Secret Serum', 'retail',
          'cai', ${w.actors.owner.userId})`),
    );
    warehouseId = await seedWarehouse(w.ta, {
      branchId: w.B,
      name: 'Service default',
      isDefault: true,
    });
    await seedStock(w.ta, w.actors.owner.userId, {
      warehouseId,
      productId,
      lots: [{ lotCode: 'L1', quantity: '50', unitCostVnd: 12_000 }],
    });
  });

  it('audits a mixed order in the same transaction with counts and totals only', async () => {
    const before = await counts();
    const created = await service.create(actorOf('owner'), w.k.kB, {
      branchId: w.B,
      items: [
        serviceItem(300_000),
        { kind: 'product', productId, quantity: 2, unitPriceVnd: 150_000 },
      ],
    });
    expect(created.totalVnd).toBe(600_000);
    expect(created.items.find((item) => item.kind === 'product')).toMatchObject({
      productId,
      quantity: 2,
      unitPriceVnd: 150_000,
    });
    const after = await counts();
    expect(after.orders - before.orders).toBe(1);
    expect(after.items - before.items).toBe(2);
    expect(after.audits - before.audits).toBe(2);
    expect(after.outbox - before.outbox).toBe(2);
    const [audit] = await query<AuditRow>(
      sql`SELECT id, outbox_event_id, action, actor_kind, actor_id, object_type, object_id,
          before, after FROM audit_logs
        WHERE object_id = ${created.id} AND action = 'customer.order_created'`,
    );
    const rows = await saleRowsOf(w.ta, created.id);
    expect(rows.documents).toHaveLength(1);
    const stockDocumentId = rows.documents[0]!.id;
    expect(audit?.after).toEqual({
      customerId: w.k.kB,
      branchId: w.B,
      itemCount: 2,
      totalVnd: 600_000,
      stockDocumentId,
      warehouseId,
    });
    const [posted] = await query<AuditRow>(
      sql`SELECT id, outbox_event_id, action, actor_kind, actor_id, object_type, object_id,
          before, after FROM audit_logs
        WHERE object_id = ${stockDocumentId} AND action = 'inventory.document_posted'`,
    );
    expect(posted?.after).toEqual({
      documentId: stockDocumentId,
      kind: 'sale_issue',
      source: 'manual',
      lineCount: 1,
      warehouseIds: [warehouseId],
      customerOrderId: created.id,
    });
    expect(JSON.stringify(audit)).not.toContain('Secret Serum');
    expect(JSON.stringify(audit)).not.toContain(productId);
  });

  it.each(['product', 'package'] as const)(
    'refuses a voucher mixed with a %s line and writes no order, line or stock document',
    async (kind) => {
      const voucherId = uuidv7();
      const customerPackageId = uuidv7();
      await withTenant(w.ta, async (tx) => {
        await tx.execute(sql`INSERT INTO vouchers
            (id, tenant_id, name, face_value_vnd, sale_price_vnd, created_by, updated_by)
          VALUES (${voucherId}, ${w.ta}, ${`Voucher ${voucherId}`}, 7000000, 7000000,
            ${w.actors.owner.userId}, ${w.actors.owner.userId})`);
        await tx.execute(sql`INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
          VALUES (${customerPackageId}, ${w.ta}, ${w.k.kB}, 'Mixed package',
            ${w.actors.owner.userId})`);
      });
      const other =
        kind === 'product'
          ? { kind, productId, quantity: 1, unitPriceVnd: 150_000 }
          : { kind, customerPackageId, unitPriceVnd: 150_000 };
      const stockDocuments = () =>
        query<{ n: number }>(sql`SELECT count(*)::int AS n FROM stock_documents`);
      const before = await counts();
      const documentsBefore = await stockDocuments();
      await expectFailure(
        () =>
          service.create(actorOf('owner'), w.k.kB, {
            branchId: w.B,
            items: [other, { kind: 'voucher', voucherId, unitPriceVnd: 7_000_000 }],
          }),
        422,
        'ORDER_VOUCHER_MIXED',
      );
      expect(await counts()).toEqual(before);
      expect(await stockDocuments()).toEqual(documentsBefore);
    },
  );

  it('refuses a product line without inventory permission and writes nothing', async () => {
    const before = await counts();
    await expectFailure(
      () =>
        service.create(actorOf('saleB'), w.k.kSale, {
          branchId: w.B,
          items: [{ kind: 'product', productId, quantity: 1, unitPriceVnd: 1000 }],
        }),
      403,
      'PERMISSION_DENIED',
    );
    expect(await counts()).toEqual(before);
  });
});

describe('CustomerOrderService voucher lines (S32-04)', () => {
  const owner = () => actorOf('owner');
  async function seedVoucher(
    tenantId: string,
    createdBy: string,
    patch: { name?: string; face?: number; price?: number; validDays?: number } = {},
  ) {
    const id = uuidv7();
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`INSERT INTO vouchers
          (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days, created_by, updated_by)
        VALUES (${id}, ${tenantId}, ${patch.name ?? `Voucher ${id}`}, ${patch.face ?? 10_000_000},
          ${patch.price ?? 7_000_000}, ${patch.validDays ?? 90}, ${createdBy}, ${createdBy})`),
    );
    return id;
  }
  const mine = (patch: Parameters<typeof seedVoucher>[2] = {}) =>
    seedVoucher(w.ta, w.actors.owner.userId, patch);
  const line = (voucherId: string, unitPriceVnd = 7_000_000) => ({
    kind: 'voucher' as const,
    voucherId,
    unitPriceVnd,
  });
  const body = (...items: unknown[]) => ({ branchId: w.B, items });

  it('snapshots the sale, owes the sale price and keeps the old order after the catalogue moves on', async () => {
    const voucherId = await mine({ name: 'Voucher gốc', face: 10_000_000, price: 7_000_000 });
    const created = await service.create(owner(), w.k.kB, body(line(voucherId)));
    expect(created.totalVnd).toBe(7_000_000);
    expect(created.items).toEqual([
      expect.objectContaining({
        kind: 'voucher',
        voucherId,
        voucherName: 'Voucher gốc',
        faceValueVnd: 10_000_000,
        validDays: 90,
        unitPriceVnd: 7_000_000,
        quantity: 1,
      }),
    ]);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE vouchers SET sale_price_vnd = 8000000, face_value_vnd = 12000000,
        version = version + 1 WHERE id = ${voucherId}`),
    );
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE vouchers SET status = 'archived', archived_at = now(),
        version = version + 1 WHERE id = ${voucherId}`),
    );
    const listed = await service.list(owner(), w.k.kB, { limit: 50 });
    expect(listed.items.find((o) => o.id === created.id)?.items).toEqual(created.items);
    await expectFailure(
      () => service.create(owner(), w.k.kB, body(line(voucherId, 8_000_000))),
      422,
      'ORDER_VOUCHER_UNAVAILABLE',
    );
  });

  it('refuses a stale price with 409 and writes nothing', async () => {
    const voucherId = await mine({ price: 7_000_000 });
    const before = await counts();
    await expectFailure(
      () => service.create(owner(), w.k.kB, body(line(voucherId, 6_000_000))),
      409,
      'ORDER_VOUCHER_PRICE_CHANGED',
    );
    expect(await counts()).toEqual(before);
  });

  it('refuses another tenant voucher and an unknown id with 422', async () => {
    const foreign = await seedVoucher(w.tb, w.actors.ownerT2.userId);
    for (const id of [foreign, uuidv7()])
      await expectFailure(
        () => service.create(owner(), w.k.kB, body(line(id))),
        422,
        'ORDER_VOUCHER_UNAVAILABLE',
      );
  });

  it('refuses an order mixing a voucher with a service and writes nothing', async () => {
    const voucherId = await mine({ price: 5_000_000 });
    const before = await counts();
    await expectFailure(
      () => service.create(owner(), w.k.kB, body(serviceItem(200_000), line(voucherId, 5_000_000))),
      422,
      'ORDER_VOUCHER_MIXED',
    );
    expect(await counts()).toEqual(before);
  });

  it('answers 403 or 404, not 422, to a mixed order without permission or out of scope', async () => {
    const voucherId = await mine();
    const mixed = body(serviceItem(200_000), line(voucherId));
    await expectFailure(
      () => service.create(actorOf('ktvB'), w.k.kB, mixed),
      403,
      'PERMISSION_DENIED',
    );
    await expectFailure(() => service.create(actorOf('editB'), w.k.kC, mixed), 404, 'NOT_FOUND');
    await expectFailure(
      () => service.create(actorOf('ownerT2', w.tb), w.k.kB, mixed),
      404,
      'NOT_FOUND',
    );
  });

  it('sells the same voucher twice as two snapshot lines', async () => {
    const voucherId = await mine({ price: 5_000_000, face: 6_000_000 });
    const twice = await service.create(
      owner(),
      w.k.kB,
      body(line(voucherId, 5_000_000), line(voucherId, 5_000_000)),
    );
    expect(twice.totalVnd).toBe(10_000_000);
    expect(twice.items).toHaveLength(2);
    for (const item of twice.items)
      expect(item).toMatchObject({ quantity: 1, faceValueVnd: 6_000_000, voucherId });
  });

  it('needs customer.order (403), the customer in scope (404) and a still-granted permission', async () => {
    const voucherId = await mine();
    await expectFailure(
      () => service.create(actorOf('ktvB'), w.k.kB, body(line(voucherId))),
      403,
      'PERMISSION_DENIED',
    );
    await expectFailure(
      () => service.create(actorOf('editB'), w.k.kC, body(line(voucherId))),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () => service.create(actorOf('ownerT2', w.tb), w.k.kB, body(line(voucherId))),
      404,
      'NOT_FOUND',
    );
    // saleB lost customer.order in the revocation test above: the very next request is 403.
    await expectFailure(
      () => service.create(actorOf('saleB'), w.k.kSale, body(line(voucherId))),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('needs no inventory permission when the order has only voucher lines', async () => {
    const voucherId = await mine();
    const created = await service.create(actorOf('editB'), w.k.kB, body(line(voucherId)));
    expect(created.status).toBe('active');
    expect(created.items[0]).toMatchObject({ kind: 'voucher', voucherId });
  });

  it('replays an Idempotency-Key without reading the catalogue again', async () => {
    const voucherId = await mine({ name: 'Voucher replay' });
    const key = `voucher-${uuidv7()}`;
    const first = await service.createKeyed(owner(), w.k.kB, body(line(voucherId)), key);
    expect(first.replayed).toBe(false);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE vouchers SET sale_price_vnd = 9000000, version = version + 1
        WHERE id = ${voucherId}`),
    );
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE vouchers SET status = 'archived', archived_at = now(),
        version = version + 1 WHERE id = ${voucherId}`),
    );
    const before = await counts();
    const again = await service.createKeyed(owner(), w.k.kB, body(line(voucherId)), key);
    expect(again.replayed).toBe(true);
    expect(again.order).toEqual(first.order);
    expect(await counts()).toEqual(before);
    await expectFailure(
      () => service.createKeyed(owner(), w.k.kB, body(line(voucherId, 7_000_001)), key),
      409,
      'IDEMPOTENCY_KEY_REUSED',
    );
  });

  it('masks a phone number in the voucher name in the answer and in lists', async () => {
    const voucherId = await mine({ name: 'Voucher 0912345678' });
    const created = await service.create(owner(), w.k.kB, body(line(voucherId)));
    const masked = maskPhonesInText('Voucher 0912345678');
    expect(created.items[0]!.voucherName).toBe(masked);
    expect(created.items[0]!.voucherName).not.toContain('0912345678');
    const listed = await service.list(owner(), w.k.kB, { limit: 50 });
    expect(JSON.stringify(listed.items.find((o) => o.id === created.id))).not.toContain(
      '0912345678',
    );
  });

  it('cancels an unpaid voucher order like any order and records no payment', async () => {
    const voucherId = await mine();
    const created = await service.create(owner(), w.k.kB, body(line(voucherId)));
    const cancelled = await service.cancel(owner(), w.k.kB, created.id, { reason: 'Sai voucher' });
    expect(cancelled.status).toBe('cancelled');
    const [row] = await query<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM customer_payments WHERE order_id = ${created.id}`,
    );
    expect(row!.n).toBe(0);
  });
});
