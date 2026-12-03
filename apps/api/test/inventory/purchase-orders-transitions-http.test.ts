// S8-11b: purchase-order approval, cancellation, close-short and second-approver behavior.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { PLAN_FEATURE_INVENTORY, purchaseOrderSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'mgrA' | 'sale' | 'doctor' | 'tech' | 'ownerB' | 'ownerC';
type Action = 'approve' | 'cancel' | 'close';
let server: Server;
let ta: string;
let tb: string;
let tc: string;
let branchA: string;
let branchB: string;
let warehouseA: string;
let warehouseB: string;
let central: string;
let supplier: string;
let product: string;
const actors = {} as Record<Key, SignedIn>;
const HOST = {
  a: `pot-${uuidv7()}.spa.localhost`,
  b: `pot-b-${uuidv7()}.spa.localhost`,
  c: `pot-c-${uuidv7()}.spa.localhost`,
};
const ROOT = '/inventory/purchase-orders';
const call = (key: Key, path: string, method = 'POST', body?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'ownerB' ? HOST.b : key === 'ownerC' ? HOST.c : HOST.a}:${server.port}`,
    `${ROOT}${path}`,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
const transition = (key: Key, id: string, action: Action, body: unknown) =>
  call(key, `/${id}/${action}`, 'POST', body);
const makeDraft = (warehouseId = warehouseA) => ({
  warehouseId,
  supplierId: supplier,
  lines: [{ productId: product, enteredUnit: 'ea', enteredQuantity: '2' }],
});
async function createOrder(key: Key = 'owner', warehouseId = warehouseA) {
  const reply = await call(key, '', 'POST', makeDraft(warehouseId));
  expect(reply.status, reply.text).toBe(201);
  return purchaseOrderSchema.parse(json(reply.text));
}
async function setStatus(
  id: string,
  status: 'approved' | 'partially_received' | 'completed' | 'cancelled',
) {
  await withTenant(ta, async (tx) => {
    if (status === 'approved')
      await tx.execute(sql`UPDATE purchase_orders SET status = 'approved',
        approved_by = ${actors.owner.userId}::uuid, approved_at = now(), completed_at = NULL
        WHERE id = ${id}::uuid`);
    if (status === 'partially_received') {
      await tx.execute(sql`UPDATE purchase_orders SET status = 'partially_received',
        approved_by = ${actors.owner.userId}::uuid, approved_at = now(), completed_at = NULL
        WHERE id = ${id}::uuid`);
      await tx.execute(sql`UPDATE purchase_order_lines SET received_quantity = 1
        WHERE purchase_order_id = ${id}::uuid`);
    }
    if (status === 'completed')
      await tx.execute(sql`UPDATE purchase_orders SET status = 'completed',
        approved_by = ${actors.owner.userId}::uuid, approved_at = now(), completed_at = now()
        WHERE id = ${id}::uuid`);
    if (status === 'cancelled')
      await tx.execute(sql`UPDATE purchase_orders SET status = 'cancelled',
        cancelled_by = ${actors.owner.userId}::uuid, cancelled_at = now(), cancel_reason = 'SQL fixture'
        WHERE id = ${id}::uuid`);
  });
}
async function setSecondApprover(tenantId: string, userId: string, enabled: boolean) {
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO inventory_settings
      (tenant_id, require_second_approver, updated_by)
      VALUES (current_setting('app.tenant_id')::uuid, ${enabled}, ${userId}::uuid)
      ON CONFLICT (tenant_id) DO UPDATE SET require_second_approver = EXCLUDED.require_second_approver,
        updated_by = EXCLUDED.updated_by, version = inventory_settings.version + 1, updated_at = now()`),
  );
}
async function auditRows(id: string) {
  return withTenant(
    ta,
    async (tx) =>
      (
        await tx.execute<{
          after: Record<string, unknown>;
          payload: Record<string, unknown>;
          action: string;
        }>(sql`SELECT a.after, a.action, o.payload FROM audit_logs a
        JOIN outbox_events o ON o.tenant_id = a.tenant_id AND o.id = a.outbox_event_id
        WHERE a.object_id = ${id}::uuid AND a.action = 'inventory.purchase_order_changed'`)
      ).rows,
  );
}

beforeAll(async () => {
  [ta, tb, tc] = await Promise.all([createTestTenant(), createTestTenant(), createTestTenant()]);
  const plans = await Promise.all([
    createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] }),
    createTestPlan(3, 10, { features: [] }),
  ]);
  for (const tenantId of [ta, tb, tc]) {
    await insertSubscription(tenantId, {
      planId: tenantId === tc ? plans[1]! : plans[0]!,
      branchQuota: 3,
      userQuota: 10,
    });
    const a = uuidv7();
    const b = uuidv7();
    if (tenantId === ta) [branchA, branchB] = [a, b];
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values([
        { id: a, tenantId, name: 'Transition A' },
        { id: b, tenantId, name: 'Transition B' },
      ]),
    );
    const roles = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
    const people =
      tenantId === ta
        ? ([
            ['owner', 'owner'],
            ['mgrA', 'manager'],
            ['sale', 'sale'],
            ['doctor', 'doctor'],
            ['tech', 'technician'],
          ] as const)
        : tenantId === tb
          ? ([['ownerB', 'owner']] as const)
          : ([['ownerC', 'owner']] as const);
    for (const [key, role] of people) {
      actors[key] = await signedIn(tenantId, `PO transitions ${key}`);
      await withTenant(tenantId, (tx) =>
        tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key].userId,
          roleId: roles[role],
          branchId: role === 'owner' ? null : a,
        }),
      );
    }
  }
  [warehouseA, warehouseB, central, supplier, product] = [
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
  ];
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES
      (${warehouseA}::uuid, current_setting('app.tenant_id')::uuid, ${branchA}::uuid, 'Transition A'),
      (${warehouseB}::uuid, current_setting('app.tenant_id')::uuid, ${branchB}::uuid, 'Transition B'),
      (${central}::uuid, current_setting('app.tenant_id')::uuid, NULL, 'Transition central')`);
    await tx.execute(sql`INSERT INTO suppliers (id, tenant_id, name)
      VALUES (${supplier}::uuid, current_setting('app.tenant_id')::uuid, 'Transition supplier')`);
    await tx.execute(sql`INSERT INTO products
      (id, tenant_id, code, name, kind, base_unit, created_by, status, archived_at)
      VALUES (${product}::uuid, current_setting('app.tenant_id')::uuid, 'POT-1',
        'Transition product', 'consumable', 'ea', ${actors.owner.userId}::uuid, 'active', NULL)`);
  });
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: {
      resolve: async (req) => {
        const host = (req.headers.host ?? '').split(':')[0];
        return host === HOST.b ? tb : host === HOST.c ? tc : ta;
      },
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('purchase-order transitions (S8-11b)', () => {
  it('approves only with the current version and distinguishes stale from invalid transitions', async () => {
    const order = await createOrder();
    expect(codeOf(await transition('owner', order.id, 'approve', {}))).toBe('400 BAD_REQUEST');
    const approved = await transition('owner', order.id, 'approve', { expectedVersion: 1 });
    expect(approved.status, approved.text).toBe(200);
    expect(purchaseOrderSchema.parse(json(approved.text))).toMatchObject({
      status: 'approved',
      approvedBy: actors.owner.userId,
      version: 2,
    });
    expect(codeOf(await transition('owner', order.id, 'approve', { expectedVersion: 2 }))).toBe(
      '409 INVALID_TRANSITION',
    );
    expect(codeOf(await transition('owner', order.id, 'approve', { expectedVersion: 1 }))).toBe(
      '409 VERSION_CONFLICT',
    );
  });

  it('rejects approval if SQL removed every order line', async () => {
    const order = await createOrder();
    await withTenant(ta, (tx) =>
      tx.execute(sql`DELETE FROM purchase_order_lines WHERE purchase_order_id = ${order.id}::uuid`),
    );
    expect(codeOf(await transition('owner', order.id, 'approve', { expectedVersion: 1 }))).toBe(
      '409 INVALID_TRANSITION',
    );
  });

  it('requires a different approver only when the tenant setting is enabled', async () => {
    const managerOrder = await createOrder('mgrA');
    const before = await auditRows(managerOrder.id);
    await setSecondApprover(ta, actors.owner.userId, true);
    expect(
      codeOf(await transition('mgrA', managerOrder.id, 'approve', { expectedVersion: 1 })),
    ).toBe('403 SECOND_APPROVER_REQUIRED');
    expect(json((await call('owner', `/${managerOrder.id}`, 'GET')).text)).toMatchObject({
      status: 'draft',
      version: 1,
    });
    expect(await auditRows(managerOrder.id)).toHaveLength(before.length);
    const ownerApprovesManager = await transition('owner', managerOrder.id, 'approve', {
      expectedVersion: 1,
    });
    expect(ownerApprovesManager.status, ownerApprovesManager.text).toBe(200);
    const ownerOrder = await createOrder();
    expect(
      codeOf(await transition('owner', ownerOrder.id, 'approve', { expectedVersion: 1 })),
    ).toBe('403 SECOND_APPROVER_REQUIRED');
  });

  it('isolates second-approver settings by tenant and treats missing or false as disabled', async () => {
    await setSecondApprover(ta, actors.owner.userId, false);
    await setSecondApprover(tb, actors.ownerB.userId, true);
    const tenantAOrder = await createOrder();
    expect(
      (await transition('owner', tenantAOrder.id, 'approve', { expectedVersion: 1 })).status,
    ).toBe(200);
    await setSecondApprover(ta, actors.owner.userId, false);
    const falseSettingOrder = await createOrder();
    expect(
      (await transition('owner', falseSettingOrder.id, 'approve', { expectedVersion: 1 })).status,
    ).toBe(200);
  });

  it('checks warehouse coverage before approval configuration for a branch manager', async () => {
    await setSecondApprover(ta, actors.owner.userId, true);
    const otherBranch = await createOrder('owner', warehouseB);
    expect(
      codeOf(await transition('mgrA', otherBranch.id, 'approve', { expectedVersion: 1 })),
    ).toBe('404 NOT_FOUND');
  });

  it('cancels drafts and approved orders with stored reasons and validates the reason body', async () => {
    const draft = await createOrder();
    const cancelledDraft = await transition('owner', draft.id, 'cancel', { reason: 'supplier' });
    expect(cancelledDraft.status, cancelledDraft.text).toBe(200);
    expect(purchaseOrderSchema.parse(json(cancelledDraft.text))).toMatchObject({
      status: 'cancelled',
      cancelReason: 'supplier',
      version: 2,
    });
    const approved = await createOrder();
    await setStatus(approved.id, 'approved');
    const reason = 'r'.repeat(500);
    const cancelledApproved = await transition('owner', approved.id, 'cancel', { reason });
    expect(cancelledApproved.status, cancelledApproved.text).toBe(200);
    expect(purchaseOrderSchema.parse(json(cancelledApproved.text))).toMatchObject({
      status: 'cancelled',
      cancelReason: reason,
    });
    for (const body of [{ reason: 'r'.repeat(501) }, {}, { reason: '' }]) {
      const order = await createOrder();
      expect(codeOf(await transition('owner', order.id, 'cancel', body))).toBe('400 BAD_REQUEST');
    }
  });

  it.each(['partially_received', 'completed', 'cancelled'] as const)(
    'does not cancel a %s order',
    async (status) => {
      const order = await createOrder();
      await setStatus(order.id, status);
      expect(
        codeOf(await transition('owner', order.id, 'cancel', { reason: 'no longer needed' })),
      ).toBe('409 INVALID_TRANSITION');
    },
  );

  it('closes approved and partially received orders short and marks them completed', async () => {
    for (const state of ['approved', 'partially_received'] as const) {
      const order = await createOrder();
      await setStatus(order.id, state);
      const reply = await transition('owner', order.id, 'close', { reason: `short ${state}` });
      expect(reply.status, reply.text).toBe(200);
      expect(purchaseOrderSchema.parse(json(reply.text))).toMatchObject({
        status: 'completed',
        closedShort: true,
        closeReason: `short ${state}`,
        completedAt: expect.any(String),
      });
    }
  });

  it('requires a non-empty bounded reason to close short', async () => {
    const order = await createOrder();
    await setStatus(order.id, 'approved');
    for (const body of [{}, { reason: '' }, { reason: 'x'.repeat(501) }])
      expect(codeOf(await transition('owner', order.id, 'close', body))).toBe('400 BAD_REQUEST');
  });

  it.each(['draft', 'completed', 'cancelled'] as const)(
    'cannot close a %s order',
    async (status) => {
      const order = await createOrder();
      if (status !== 'draft') await setStatus(order.id, status);
      expect(codeOf(await transition('owner', order.id, 'close', { reason: 'closing' }))).toBe(
        '409 INVALID_TRANSITION',
      );
    },
  );

  it.each([
    ['approve', { expectedVersion: 1 }],
    ['cancel', { reason: 'because' }],
    ['close', { reason: 'because' }],
  ] as const)(
    '%s enforces permission, branch coverage, tenant and plan gates',
    async (action, body) => {
      await setSecondApprover(ta, actors.owner.userId, false);
      const order = await createOrder();
      if (action === 'close') await setStatus(order.id, 'approved');
      const reply = await transition('owner', order.id, action, body);
      expect(reply.status, reply.text).toBe(200);
      for (const key of ['sale', 'doctor', 'tech'] as const)
        expect(codeOf(await transition(key, order.id, action, body))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await transition('ownerB', order.id, action, body))).toBe('404 NOT_FOUND');
      expect(codeOf(await transition('ownerC', order.id, action, body))).toBe(
        '403 INVENTORY_DISABLED',
      );
      for (const warehouseId of [warehouseB, central]) {
        const outside = await createOrder('owner', warehouseId);
        expect(codeOf(await transition('mgrA', outside.id, action, body))).toBe('404 NOT_FOUND');
      }
    },
  );

  it('writes one action-only audit per transition and rolls back state on audit failure', async () => {
    const approved = await createOrder();
    const cancelled = await createOrder();
    const closed = await createOrder();
    const sensitiveReason = `secret-${uuidv7()}`;
    expect((await transition('owner', approved.id, 'approve', { expectedVersion: 1 })).status).toBe(
      200,
    );
    expect(
      (await transition('owner', cancelled.id, 'cancel', { reason: sensitiveReason })).status,
    ).toBe(200);
    await setStatus(closed.id, 'approved');
    expect(
      (await transition('owner', closed.id, 'close', { reason: sensitiveReason })).status,
    ).toBe(200);
    for (const [id, action] of [
      [approved.id, 'approve'],
      [cancelled.id, 'cancel'],
      [closed.id, 'close'],
    ] as const) {
      const rows = await auditRows(id);
      expect(rows.filter((row) => row.after.action === action)).toHaveLength(1);
      expect(rows.find((row) => row.after.action === action)?.after).toEqual({ action });
      expect(JSON.stringify(rows)).not.toContain(sensitiveReason);
    }
    const failure = await createOrder();
    const spy = vi.spyOn(server.app.get(AuditWriter), 'record');
    try {
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      expect(
        (await transition('owner', failure.id, 'approve', { expectedVersion: 1 })).status,
      ).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(json((await call('owner', `/${failure.id}`, 'GET')).text)).toMatchObject({
      status: 'draft',
      version: 1,
      approvedBy: null,
      cancelledBy: null,
    });
    expect((await auditRows(failure.id)).filter((row) => row.after.action === 'approve')).toEqual(
      [],
    );
  });

  it('serializes parallel approvals, cancellations and approval versus cancellation', async () => {
    const approveOrder = await createOrder();
    const approvals = await Promise.all(
      [0, 1].map(() => transition('owner', approveOrder.id, 'approve', { expectedVersion: 1 })),
    );
    expect(approvals.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(
      (await auditRows(approveOrder.id)).filter((row) => row.after.action === 'approve'),
    ).toHaveLength(1);

    const cancelOrder = await createOrder();
    const cancellations = await Promise.all(
      [0, 1].map(() => transition('owner', cancelOrder.id, 'cancel', { reason: 'raced' })),
    );
    expect(cancellations.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(codeOf(cancellations.find((reply) => reply.status === 409)!)).toBe(
      '409 INVALID_TRANSITION',
    );

    const mixed = await createOrder();
    const [approve, cancel] = await Promise.all([
      transition('owner', mixed.id, 'approve', { expectedVersion: 1 }),
      transition('owner', mixed.id, 'cancel', { reason: 'wins last' }),
    ]);
    expect(cancel.status).toBe(200);
    expect([200, 409]).toContain(approve.status);
    const final = json((await call('owner', `/${mixed.id}`, 'GET')).text);
    expect(final).toMatchObject({ status: 'cancelled' });
    expect(final.approvedBy !== null).toBe(approve.status === 200);
    const transitions = (await auditRows(mixed.id)).filter((row) =>
      ['approve', 'cancel'].includes(String(row.after.action)),
    );
    expect(transitions).toHaveLength(
      Number(approve.status === 200) + Number(cancel.status === 200),
    );
  });
});
