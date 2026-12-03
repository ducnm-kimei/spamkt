// S8-12a: tenant settings and serialized branch defaults through real HTTP and RLS.
import { inventorySettingsSchema, warehouseSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import { type ConsumptionActor, consumptionWorld } from './consumption.fixture.js';

let world: Awaited<ReturnType<typeof consumptionWorld>>;
const path = '/inventory/settings';
const defaults = {
  autoDeductEnabled: false,
  autoDeductEnabledAt: null,
  expiryAlertDays: 30,
  requireSecondApprover: false,
  version: 0,
};
async function settings(actor: ConsumptionActor = 'owner') {
  const reply = await world.get(actor, path);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return inventorySettingsSchema.parse(json(reply.text));
}
async function put(changes: Record<string, unknown> = {}, actor: ConsumptionActor = 'owner') {
  const current = await settings();
  return world.call(actor, 'PUT', path, {
    autoDeductEnabled: current.autoDeductEnabled,
    expiryAlertDays: current.expiryAlertDays,
    requireSecondApprover: current.requireSecondApprover,
    expectedVersion: current.version,
    ...changes,
  });
}
const audits = (action = 'inventory.settings_changed', objectId = world.ta) =>
  withTenant(world.ta, async (tx) => {
    const { rows } = await tx.execute<{
      objectType: string;
      actorId: string;
      after: Record<string, unknown>;
      eventType: string;
    }>(sql`SELECT a.object_type AS "objectType", a.actor_id::text AS "actorId", a.after,
      o.event_type AS "eventType" FROM audit_logs a
      JOIN outbox_events o ON o.id = a.outbox_event_id AND o.tenant_id = a.tenant_id
      WHERE a.action = ${action} AND a.object_id = ${objectId}::uuid ORDER BY a.created_at, a.id`);
    return rows;
  });
const warehouse = (id: string) =>
  withTenant(world.ta, async (tx) => {
    const { rows } = await tx.execute<{ isDefault: boolean; version: number }>(sql`
      SELECT is_default AS "isDefault", version FROM warehouses WHERE id = ${id}::uuid`);
    return rows[0]!;
  });
const branchDefaults = () =>
  withTenant(world.ta, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM warehouses
      WHERE branch_id = ${world.branchA}::uuid AND is_default`);
    return rows;
  });
async function createWarehouse() {
  const reply = await world.post('mgrA', '/inventory/warehouses', {
    name: `Default ${uuidv7()}`,
    branchId: world.branchA,
  });
  expect(reply.status, reply.text).toBe(201);
  return warehouseSchema.parse(json(reply.text));
}
const setDefault = async (actor: ConsumptionActor, id: string, expectedVersion?: number) =>
  world.post(actor, `/inventory/warehouses/${id}/default`, {
    expectedVersion: expectedVersion ?? (await warehouse(id)).version,
  });

beforeAll(async () => {
  world = await consumptionWorld();
}, 60_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await world?.close();
});

describe('inventory settings', () => {
  it('returns defaults without creating a row for owner and branch manager', async () => {
    expect(await settings()).toEqual(defaults);
    expect(await settings('mgrA')).toEqual(defaults);
    expect(codeOf(await put())).toBe('200');
    expect(await settings()).toEqual(defaults);
    const result = await withTenant(world.ta, (tx) =>
      tx.execute(sql`SELECT tenant_id FROM inventory_settings`),
    );
    expect(result.rows).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it.each([
    ['tech', '403 PERMISSION_DENIED'],
    ['sale', '403 PERMISSION_DENIED'],
    ['ownerC', '403 INVENTORY_DISABLED'],
  ] as const)('gates GET for %s', async (actor, expected) => {
    expect(codeOf(await world.get(actor, path))).toBe(expected);
  });

  it.each([
    ['mgrA', '403 PERMISSION_DENIED'],
    ['tech', '403 PERMISSION_DENIED'],
    ['sale', '403 PERMISSION_DENIED'],
    ['ownerC', '403 INVENTORY_DISABLED'],
  ] as const)('gates PUT for %s before parsing the body', async (actor, expected) => {
    expect(codeOf(await world.call(actor, 'PUT', path, {}))).toBe(expected);
  });

  it('enables auto deduction with a UTC mark and a private transactional audit', async () => {
    const before = Date.now();
    const reply = await put({ autoDeductEnabled: true });
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const saved = inventorySettingsSchema.parse(json(reply.text));
    expect(saved).toEqual({
      ...defaults,
      autoDeductEnabled: true,
      autoDeductEnabledAt: expect.any(String),
      version: 1,
    });
    expect(saved.autoDeductEnabledAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Math.abs(Date.parse(saved.autoDeductEnabledAt!) - before)).toBeLessThan(5_000);
    expect(await settings()).toEqual(saved);
    expect(await audits()).toEqual([
      {
        objectType: 'inventory_settings',
        actorId: world.actors.owner.userId,
        after: { fields: ['autoDeductEnabled'] },
        eventType: 'audit.inventory.settings_changed',
      },
    ]);
    expect(await settings('ownerB')).toEqual(defaults);
  });

  it.each([0, 5])('rejects stale version %s without writing', async (expectedVersion) => {
    const before = await settings();
    const audit = await audits();
    expect(codeOf(await put({ expectedVersion, expiryAlertDays: 31 }))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(await settings()).toEqual(before);
    expect(await audits()).toEqual(audit);
  });

  it.each([6, 181])(
    'reports invalid expiry days %s as a business error',
    async (expiryAlertDays) => {
      const before = await settings();
      expect(codeOf(await put({ expiryAlertDays }))).toBe('422 EXPIRY_DAYS_INVALID');
      expect(await settings()).toEqual(before);
    },
  );

  it.each([7, 180])('accepts expiry bound %s', async (expiryAlertDays) => {
    const reply = await put({ expiryAlertDays });
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text).expiryAlertDays).toBe(expiryAlertDays);
  });

  it.each([
    { expiryAlertDays: '30' },
    { extra: true },
    { expiryAlertDays: 7.5 },
    { autoDeductEnabled: 'true' },
    { expectedVersion: -1 },
  ])('rejects malformed or extra fields: %j', async (changes) => {
    expect(codeOf(await put(changes))).toBe('400 BAD_REQUEST');
  });

  it('does not write or audit unchanged values', async () => {
    const before = await settings();
    const audit = await audits();
    const reply = await put();
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual(before);
    expect(await settings()).toEqual(before);
    expect(await audits()).toEqual(audit);
  });

  it('keeps the mark when disabling and advances it only on reenable', async () => {
    const before = await settings();
    const off = await put({ autoDeductEnabled: false });
    expect(off.status, off.text).toBe(200);
    expect(json(off.text).autoDeductEnabledAt).toBe(before.autoDeductEnabledAt);
    const on = await put({ autoDeductEnabled: true });
    expect(on.status, on.text).toBe(200);
    expect(Date.parse(String(json(on.text).autoDeductEnabledAt))).toBeGreaterThan(
      Date.parse(before.autoDeductEnabledAt!),
    );
  });

  it('audits only changed field codes in sorted order and preserves the enabled mark', async () => {
    const before = await settings();
    const reply = await put({ expiryAlertDays: 30, requireSecondApprover: true });
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({
      ...before,
      expiryAlertDays: 30,
      requireSecondApprover: true,
      version: before.version + 1,
    });
    expect((await audits()).at(-1)?.after).toEqual({
      fields: ['expiryAlertDays', 'requireSecondApprover'],
    });
  });

  it('rolls back a settings write if audit recording fails', async () => {
    const before = await settings();
    const audit = await audits();
    const spy = vi
      .spyOn(AuditWriter.prototype, 'record')
      .mockRejectedValueOnce(new Error('audit failed'));
    try {
      expect((await put({ requireSecondApprover: false })).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(await settings()).toEqual(before);
    expect(await audits()).toEqual(audit);
  });
});

describe('branch default warehouse', () => {
  it('lets the owner set a branch default and audits set_default', async () => {
    const reply = await setDefault('owner', world.whB);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(warehouseSchema.parse(json(reply.text))).toMatchObject({
      id: world.whB,
      isDefault: true,
      version: 2,
    });
    expect(await audits('inventory.warehouse_changed', world.whB)).toEqual([
      {
        objectType: 'warehouse',
        actorId: world.actors.owner.userId,
        after: { action: 'set_default', branchId: world.branchB },
        eventType: 'audit.inventory.warehouse_changed',
      },
    ]);
  });

  it('lets a branch manager replace its default and increments both warehouse versions', async () => {
    const created = await createWarehouse();
    const before = await warehouse(world.whA);
    const reply = await setDefault('mgrA', created.id, created.version);
    expect(reply.status, reply.text).toBe(200);
    expect(warehouseSchema.parse(json(reply.text))).toMatchObject({
      isDefault: true,
      version: 2,
    });
    expect(await warehouse(world.whA)).toEqual({
      isDefault: false,
      version: before.version + 1,
    });
    expect(await branchDefaults()).toEqual([{ id: created.id }]);
    const audit = await audits('inventory.warehouse_changed', created.id);
    expect(codeOf(await setDefault('mgrA', created.id))).toBe('200');
    expect(await warehouse(created.id)).toEqual({ isDefault: true, version: 2 });
    expect(await audits('inventory.warehouse_changed', created.id)).toEqual(audit);
    expect(codeOf(await setDefault('mgrA', created.id, 1))).toBe('409 VERSION_CONFLICT');
  });

  it.each([
    ['mgrA', 'whB', '404 NOT_FOUND'],
    ['mgrB', 'whA', '404 NOT_FOUND'],
    ['owner', 'central', '400 BAD_REQUEST'],
    ['mgrA', 'central', '404 NOT_FOUND'],
    ['owner', 'whArch', '422 WAREHOUSE_ARCHIVED'],
    ['tech', 'whA', '403 PERMISSION_DENIED'],
    ['ownerC', 'whA', '403 INVENTORY_DISABLED'],
    ['ownerB', 'whA', '404 NOT_FOUND'],
  ] as const)('gates %s default %s as %s', async (actor, key, expected) => {
    const before = await warehouse(world[key]);
    expect(codeOf(await setDefault(actor, world[key]))).toBe(expected);
    expect(await warehouse(world[key])).toEqual(before);
  });

  it.each([
    {},
    { expectedVersion: 0 },
    { expectedVersion: '1' },
    { expectedVersion: 1, extra: true },
  ])('rejects an invalid default request: %j', async (body) => {
    const reply = await world.post('owner', `/inventory/warehouses/${world.whA}/default`, body);
    expect(codeOf(reply)).toBe('400 BAD_REQUEST');
  });

  it('serializes concurrent defaults on two different warehouses', async () => {
    const first = await createWarehouse();
    const second = await createWarehouse();
    const replies = await Promise.all([
      setDefault('mgrA', first.id, first.version),
      setDefault('mgrA', second.id, second.version),
    ]);
    expect(replies.map(codeOf)).toEqual(['200', '200']);
    expect(replies.map((reply) => warehouseSchema.parse(json(reply.text)).isDefault)).toEqual([
      true,
      true,
    ]);
    const remaining = await branchDefaults();
    expect(remaining).toHaveLength(1);
    expect([first.id, second.id]).toContain(remaining[0]!.id);
  });

  it('rolls back the old default and target when audit recording fails', async () => {
    const created = await createWarehouse();
    const before = await branchDefaults();
    const previous = await warehouse(before[0]!.id);
    const audit = await audits('inventory.warehouse_changed', created.id);
    const spy = vi
      .spyOn(AuditWriter.prototype, 'record')
      .mockRejectedValueOnce(new Error('audit failed'));
    try {
      expect((await setDefault('mgrA', created.id, created.version)).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(await warehouse(created.id)).toEqual({ isDefault: false, version: created.version });
    expect(await branchDefaults()).toEqual(before);
    expect(await warehouse(before[0]!.id)).toEqual(previous);
    expect(await audits('inventory.warehouse_changed', created.id)).toEqual(audit);
  });
});
