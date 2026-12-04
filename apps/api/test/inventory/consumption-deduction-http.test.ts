// S8-17a: deduction status is a scoped, read-only projection of appointment inventory facts.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postDocument } from '../../src/modules/inventory/stock-ledger.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import { consumptionWorld } from './consumption.fixture.js';

let world: Awaited<ReturnType<typeof consumptionWorld>>;
const pathOf = (id: string) => `/inventory/appointments/${id}/deduction`;

const stateOf = async (appointmentId: string) => {
  const appointment = await world.snapshot(appointmentId);
  const ledger = await withTenant(world.ta, async (tx) => {
    const { rows } = await tx.execute(sql`SELECT
      (SELECT count(*)::int FROM stock_documents) AS documents,
      (SELECT count(*)::int FROM stock_movements) AS movements,
      (SELECT coalesce(jsonb_agg(jsonb_build_array(warehouse_id, product_id, lot_code, quantity)
        ORDER BY warehouse_id, product_id, lot_code), '[]'::jsonb) FROM stock_balances) AS balances,
      (SELECT count(*)::int FROM stock_pending_issues) AS issues,
      (SELECT count(*)::int FROM stock_pending_issue_resolutions) AS resolutions,
      (SELECT count(*)::int FROM stock_auto_deduction_claims) AS claims,
      (SELECT count(*)::int FROM audit_logs) AS audits,
      (SELECT count(*)::int FROM outbox_events) AS outbox,
      (SELECT auto_deduct_enabled FROM inventory_settings
        WHERE tenant_id = current_setting('app.tenant_id')::uuid) AS auto_deduct_enabled`);
    return rows[0];
  });
  return { appointment, ledger };
};

const expectStatus = async (
  actor: Parameters<typeof world.get>[0],
  appointmentId: string,
  status: 'off' | 'none' | 'deducted' | 'pending',
) => {
  const before = await stateOf(appointmentId);
  const reply = await world.get(actor, pathOf(appointmentId));
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  const body = json(reply.text);
  expect(body).toEqual({ appointmentId, status });
  expect(Object.keys(body).sort()).toEqual(['appointmentId', 'status']);
  expect(reply.text).not.toContain(world.customerCanary);
  expect(reply.text).not.toContain(world.c1);
  expect(reply.text).not.toContain('+84901234567');
  expect(await stateOf(appointmentId)).toEqual(before);
};

const setAutoDeduct = async (enabled: boolean) => {
  const current = await world.get('owner', '/inventory/settings');
  expect(current.status, current.text).toBe(200);
  const settings = json(current.text);
  const reply = await world.call('owner', 'PUT', '/inventory/settings', {
    autoDeductEnabled: enabled,
    expiryAlertDays: settings.expiryAlertDays,
    requireSecondApprover: settings.requireSecondApprover,
    expectedVersion: settings.version,
  });
  expect(reply.status, reply.text).toBe(200);
};
const enableAutoDeduct = () => setAutoDeduct(true);

const pendingIssue = async (appointmentId: string, productId: string) => {
  const id = uuidv7();
  await withTenant(world.ta, (tx) =>
    tx.execute(sql`INSERT INTO stock_pending_issues
      (id, tenant_id, appointment_id, product_id, warehouse_id, shortage_quantity,
       reason_code, source_document_id)
      VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${appointmentId}::uuid,
        ${productId}::uuid, NULL, 1, 'no_default_warehouse', NULL)`),
  );
  return id;
};

beforeAll(async () => {
  world = await consumptionWorld();
}, 60_000);
afterAll(async () => {
  await world?.close();
});

describe('appointment consumption deduction status', () => {
  it('allows the assigned performer and hides another performer appointment', async () => {
    await expectStatus('tech', world.apptA1, 'off');
    await expectStatus('tech2', world.apptB, 'off');

    const before = await stateOf(world.apptA2);
    const otherPerformer = await world.get('tech', pathOf(world.apptA2));
    expect(codeOf(otherPerformer), otherPerformer.text).toBe('404 NOT_FOUND');
    expect(await stateOf(world.apptA2)).toEqual(before);
  });

  it('allows a covered branch or all-scope reader to read another performer status', async () => {
    await expectStatus('mgrA', world.apptA2, 'off');
    await expectStatus('doctor', world.apptB, 'off');

    for (const [actor, appointmentId] of [
      ['mgrA', world.apptB],
      ['mgrB', world.apptA1],
    ] as const) {
      const reply = await world.get(actor, pathOf(appointmentId));
      expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
    }
  });

  it('allows a manage-only reader to read a covered status', async () => {
    await world.setPermissions(
      'mgrA',
      [{ permission: 'inventory.manage', scope: 'branch' }],
      [world.branchA],
    );
    await expectStatus('mgrA', world.apptA1, 'off');
  });

  it.each(['apptA1', 'apptCheckedIn', 'apptCompleted'] as const)(
    'allows assigned consume-only access to the in-service appointment %s',
    async (key) => {
      await expectStatus('tech', world[key], 'off');
    },
  );

  it('requires in-service status for consume-only access, including branch and all scopes', async () => {
    const before = await stateOf(world.apptConfirmed);
    for (const scope of ['assigned', 'branch', 'all'] as const) {
      await world.setPermissions(
        'tech',
        [{ permission: 'inventory.consume', scope }],
        [world.branchA],
      );
      const reply = await world.get('tech', pathOf(world.apptConfirmed));
      expect(codeOf(reply), reply.text).toBe('409 APPOINTMENT_NOT_IN_SERVICE');
    }
    expect(await stateOf(world.apptConfirmed)).toEqual(before);
    await world.setPermissions(
      'tech',
      [{ permission: 'inventory.consume', scope: 'assigned' }],
      [world.branchA],
    );
    for (const permission of ['inventory.view', 'inventory.manage'] as const) {
      await world.setPermissions('mgrA', [{ permission, scope: 'branch' }], [world.branchA]);
      await expectStatus('mgrA', world.apptConfirmed, 'off');
    }
    await expectStatus('doctor', world.apptConfirmed, 'off');
  });

  it('keeps assigned consumption separate from reader coverage in another branch', async () => {
    await world.setPermissions(
      'tech',
      [
        { permission: 'inventory.consume', scope: 'assigned' },
        { permission: 'inventory.view', scope: 'branch' },
      ],
      [world.branchB],
    );
    await expectStatus('tech', world.apptB, 'off');
    await expectStatus('tech', world.apptA1, 'off');

    const reply = await world.get('tech', pathOf(world.apptA2));
    expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
    const outsideService = await world.get('tech', pathOf(world.apptConfirmed));
    expect(codeOf(outsideService), outsideService.text).toBe('409 APPOINTMENT_NOT_IN_SERVICE');
  });

  it('keeps assigned consumption separate from a consume branch grant elsewhere', async () => {
    await world.setPermissions(
      'tech2',
      [{ permission: 'inventory.consume', scope: 'assigned' }],
      [world.branchA],
    );
    await world.setPermissions(
      'tech2',
      [{ permission: 'inventory.consume', scope: 'branch' }],
      [world.branchB],
      { retainExisting: true },
    );
    await expectStatus('tech2', world.apptA2, 'off');
    await expectStatus('tech2', world.apptB, 'off');
    const reply = await world.get('tech2', pathOf(world.apptA1));
    expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
  });

  it('rechecks permissions after a warmed read and returns 403 after revocation', async () => {
    const role = await world.setPermissions(
      'mgrA',
      [{ permission: 'inventory.view', scope: 'branch' }],
      [world.branchA],
    );
    await expectStatus('mgrA', world.apptA1, 'off');
    await role.revoke('inventory.view', { invalidateCache: false });

    const reply = await world.get('mgrA', pathOf(world.apptA1));
    expect(codeOf(reply), reply.text).toBe('403 PERMISSION_DENIED');
  });

  it('rechecks target coverage while another branch grant remains', async () => {
    const role = await world.setPermissions(
      'mgrA',
      [
        { permission: 'inventory.view', scope: 'branch' },
        { permission: 'inventory.manage', scope: 'branch' },
      ],
      [world.branchA, world.branchB],
    );
    await expectStatus('mgrA', world.apptA1, 'off');
    await role.setBranches([world.branchB], { invalidateCache: false });

    const hidden = await world.get('mgrA', pathOf(world.apptA1));
    expect(codeOf(hidden), hidden.text).toBe('404 NOT_FOUND');
    await expectStatus('mgrA', world.apptB, 'off');
  });

  it('returns 403 for missing function and disabled inventory, and 404 for hidden ids', async () => {
    for (const [actor, appointmentId, expected] of [
      ['sale', world.apptA1, '403 PERMISSION_DENIED'],
      ['ownerC', world.apptA1, '403 INVENTORY_DISABLED'],
      ['owner', 'not-a-uuid', '404 NOT_FOUND'],
      ['owner', uuidv7(), '404 NOT_FOUND'],
      ['ownerB', world.apptA1, '404 NOT_FOUND'],
    ] as const) {
      const reply = await world.get(actor, pathOf(appointmentId));
      expect(codeOf(reply), reply.text).toBe(expected);
    }
  });

  it('projects only current deduction facts and performs no writes on GET', async () => {
    await enableAutoDeduct();
    await setAutoDeduct(false);
    await expectStatus('tech', world.apptA1, 'off');
    await enableAutoDeduct();

    const manual = await world.post(
      'owner',
      `/inventory/appointments/${world.apptA1}/consumption`,
      {
        warehouseId: world.whA,
        lines: [{ productId: world.p3, enteredUnit: 'ea', enteredQuantity: '1', lotCode: 'L3' }],
      },
      uuidv7(),
    );
    expect(manual.status, manual.text).toBe(201);
    await withTenant(world.ta, (tx) =>
      tx.execute(sql`INSERT INTO stock_auto_deduction_claims (tenant_id, appointment_id)
        VALUES (current_setting('app.tenant_id')::uuid, ${world.apptA2}::uuid)`),
    );
    await expectStatus('tech', world.apptA1, 'none');
    await expectStatus('tech2', world.apptA2, 'none');

    await withTenant(world.ta, (tx) =>
      postDocument(tx, {
        kind: 'consumption',
        source: 'auto_deduct',
        warehouseId: world.whA,
        destWarehouseId: null,
        appointmentId: world.apptCompleted,
        actorUserId: null,
        idempotencyKey: null,
        requestHash: null,
        reasonCode: null,
        note: null,
        lines: [],
      }),
    );
    await expectStatus('tech', world.apptCompleted, 'none');

    await withTenant(world.ta, (tx) =>
      postDocument(tx, {
        kind: 'consumption',
        source: 'auto_deduct',
        warehouseId: world.whA,
        destWarehouseId: null,
        appointmentId: world.apptCheckedIn,
        actorUserId: null,
        idempotencyKey: null,
        requestHash: null,
        reasonCode: null,
        note: null,
        lines: [
          {
            lineNo: 1,
            kind: 'consumption',
            warehouseId: world.whA,
            productId: world.p1,
            enteredUnit: 'ml',
            enteredQuantity: '1',
            lotCode: 'L1',
            expiryDate: null,
          },
        ],
      }),
    );
    await expectStatus('tech', world.apptCheckedIn, 'deducted');

    await pendingIssue(world.apptA1, world.p2);
    await expectStatus('tech', world.apptA1, 'pending');
    const partiallyDeducted = await pendingIssue(world.apptCheckedIn, world.p2);
    await expectStatus('tech', world.apptCheckedIn, 'pending');
    await setAutoDeduct(false);
    await expectStatus('tech', world.apptCheckedIn, 'off');
    await enableAutoDeduct();
    const resolvedPartial = await world.post(
      'owner',
      `/inventory/pending-issues/${partiallyDeducted}/dismiss`,
      { reason: 'Resolved partial deduction fixture' },
    );
    expect(resolvedPartial.status, resolvedPartial.text).toBe(200);
    await expectStatus('tech', world.apptCheckedIn, 'deducted');

    const dismissed = await pendingIssue(world.apptA2, world.p1);
    const dismissReply = await world.post(
      'owner',
      `/inventory/pending-issues/${dismissed}/dismiss`,
      { reason: 'Resolved for deduction status fixture' },
    );
    expect(dismissReply.status, dismissReply.text).toBe(200);
    await expectStatus('tech2', world.apptA2, 'none');

    const retry = await pendingIssue(world.apptCompleted, world.p2);
    const retryReply = await world.post('owner', `/inventory/pending-issues/${retry}/retry`);
    expect(retryReply.status, retryReply.text).toBe(200);
    await expectStatus('tech', world.apptCompleted, 'deducted');
  });
});
