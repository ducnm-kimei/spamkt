// S8-13b: live alert boundaries, tenant RLS, scoped counts and tuple pagination.
import { alertPageSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { codeOf, config, json } from '../support/session-http.js';
import { consumptionWorld } from './consumption.fixture.js';

let w: Awaited<ReturnType<typeof consumptionWorld>>;
const path = '/inventory/alerts';
const cursor = (tuple: unknown[]) => Buffer.from(JSON.stringify(tuple)).toString('base64url');
const level = (warehouseId: string, productId: string, min = '20') =>
  asOwnerTenant(w.ta, (c) =>
    c.query(
      `INSERT INTO stock_min_levels
    (tenant_id, warehouse_id, product_id, min_quantity, updated_by) VALUES ($1,$2,$3,$4,$5)`,
      [w.ta, warehouseId, productId, min, w.actors.owner.userId],
    ),
  );
const page = async (actor: Parameters<typeof w.get>[0] = 'owner', query = '') => {
  const reply = await w.get(actor, path + query);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  for (const value of [w.customerCanary, w.c1, 'customer', 'phone', '+84901234567'])
    expect(reply.text).not.toContain(value);
  return alertPageSchema.parse(json(reply.text));
};
const receipt = async (warehouseId: string, lines: Record<string, unknown>[], kind = 'receipt') => {
  const reply = await w.post(
    'owner',
    '/inventory/documents',
    { kind, warehouseId, lines },
    uuidv7(),
  );
  expect(reply.status, reply.text).toBe(201);
};
beforeEach(async () => {
  openDatabase(undefined, config.database, config.platformDatabase);
  w = await consumptionWorld();
}, 60_000);
afterEach(async () => {
  await w?.close();
});

describe('inventory alerts', () => {
  it('checks reader permission and the plan', async () => {
    for (const [actor, expected] of [
      ['sale', '403 PERMISSION_DENIED'],
      ['tech', '403 PERMISSION_DENIED'],
      ['ownerC', '403 INVENTORY_DISABLED'],
    ] as const)
      expect(codeOf(await w.get(actor, path))).toBe(expected);
  });
  it('counts and lists only covered warehouses, including central only for all scope', async () => {
    for (const warehouse of [w.whA, w.whB, w.central]) await level(warehouse, w.p1);
    const all = await page();
    expect(all.counts.lowStock).toBe(3);
    expect(all.items.map((i) => i.warehouseId).sort()).toEqual([w.whA, w.whB, w.central].sort());
    expect(await page('doctor')).toEqual(all);
    for (const [actor, warehouseId] of [
      ['mgrA', w.whA],
      ['mgrB', w.whB],
    ] as const) {
      const scoped = await page(actor);
      expect(scoped.counts.lowStock).toBe(1);
      expect(scoped.items.map((i) => i.warehouseId)).toEqual([warehouseId]);
    }
    for (const warehouse of [w.whB, w.central])
      expect(codeOf(await w.get('mgrA', `${path}?warehouseId=${warehouse}`))).toBe('404 NOT_FOUND');
    expect((await page('owner', `?warehouseId=${w.whA}`)).counts.lowStock).toBe(1);
    expect((await page('ownerB')).items).toEqual([]);
    expect((await page('ownerB')).counts).toEqual({
      lowStock: 0,
      expiring: 0,
      expired: 0,
      pendingIssues: 0,
    });
    expect(codeOf(await w.get('ownerB', `${path}?warehouseId=${w.whA}`))).toBe('404 NOT_FOUND');
    const warehouseB = uuidv7(),
      productB = uuidv7();
    await asOwnerTenant(w.tb, async (c) => {
      await c.query("INSERT INTO warehouses (id,tenant_id,name) VALUES ($1,$2,'B')", [
        warehouseB,
        w.tb,
      ]);
      await c.query(
        `INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
        VALUES ($1,$2,'B','B','consumable','ea',$3)`,
        [productB, w.tb, w.actors.ownerB.userId],
      );
      await c.query(
        `INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by)
        VALUES ($1,$2,$3,1,$4)`,
        [w.tb, warehouseB, productB, w.actors.ownerB.userId],
      );
    });
    expect((await page('ownerB')).items).toMatchObject([
      { warehouseId: warehouseB, productId: productB, quantity: '0' },
    ]);
    expect((await page()).counts.lowStock).toBe(3);
  });
  it('sums lots, includes missing balances, and excludes equal, zero and archived minimums', async () => {
    await level(w.whA, w.p1, '13'); // 5 + 8 across lots, plus the disposed zero lot.
    await level(w.whA, w.p2, '4.001');
    await level(w.whB, w.p2, '1'); // No balance row.
    await level(w.central, w.p2, '0');
    await level(w.whArch, w.p1);
    await level(w.whB, w.p3);
    const archived = await w.post('owner', `/inventory/products/${w.p3}/archive`);
    expect(archived.status, archived.text).toBe(200);
    const result = await page();
    expect(result.counts.lowStock).toBe(2);
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          warehouseId: w.whA,
          productId: w.p2,
          quantity: '4.000',
          minQuantity: '4.001',
        }),
        expect.objectContaining({ warehouseId: w.whB, productId: w.p2, quantity: '0' }),
      ]),
    );
    await asOwnerTenant(w.ta, (c) =>
      c.query(
        'UPDATE stock_min_levels SET min_quantity = 12 WHERE warehouse_id = $1 AND product_id = $2',
        [w.whA, w.p1],
      ),
    );
    expect((await page()).counts.lowStock).toBe(2);
  });
  it('uses inclusive Vietnam expiry boundaries and live settings, ignoring empty and undated lots', async () => {
    const dates = await withTenant(
      w.ta,
      async (tx) =>
        (
          await tx.execute<{ day: number; date: string }>(sql`
      SELECT day, ((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + day)::text AS date
      FROM unnest(ARRAY[-1,0,7,8,30,31]) day`)
        ).rows,
    );
    const date = (day: number) => dates.find((d) => d.day === day)!.date;
    const line = (day: number) => ({
      productId: w.p2,
      enteredUnit: 'ea',
      enteredQuantity: '1',
      lotCode: `EDGE${day}`,
      expiryDate: date(day),
    });
    await receipt(
      w.whA,
      dates.map((d) => line(d.day)),
    );
    await receipt(w.whB, [line(0)]);
    await receipt(w.central, [line(0)]);
    await receipt(w.whA, [{ ...line(0), lotCode: 'EMPTY' }]);
    await receipt(w.whA, [{ ...line(0), lotCode: 'EMPTY' }], 'disposal');
    let result = await page('owner', '?kind=expiring');
    expect(result.counts.expiring).toBe(6);
    expect(result.counts.expired).toBe(1);
    expect(
      result.items
        .filter((i) => i.warehouseId === w.whA)
        .map((i) => (i.kind === 'expiring' ? i.daysLeft : null)),
    ).toEqual([0, 7, 8, 30]);
    expect((await page('mgrA', '?kind=expiring')).counts.expiring).toBe(4);
    expect((await page('owner', '?kind=expired')).items).toMatchObject([
      { daysLeft: -1, lotCode: 'EDGE-1' },
    ]);
    const put = await w.call('owner', 'PUT', '/inventory/settings', {
      expectedVersion: 0,
      autoDeductEnabled: false,
      expiryAlertDays: 7,
      requireSecondApprover: false,
    });
    expect(put.status, put.text).toBe(200);
    result = await page('owner', '?kind=expiring');
    expect(result.counts.expiring).toBe(4);
    const seen = [];
    let next: string | null = null;
    do {
      const part = await page('owner', `?kind=expiring&limit=2${next ? `&cursor=${next}` : ''}`);
      seen.push(...part.items);
      next = part.nextCursor;
    } while (next);
    expect(seen).toEqual(result.items);
  });
  it('counts only open pending issues, with null warehouses visible only to all scope', async () => {
    const ids = [uuidv7(), uuidv7(), uuidv7()];
    await asOwnerTenant(w.ta, async (c) => {
      for (const [index, warehouseId, appointmentId] of [
        [0, w.whA, w.apptA1],
        [1, w.whB, w.apptB],
        [2, null, w.apptA2],
      ] as const)
        await c.query(
          `INSERT INTO stock_pending_issues (id,tenant_id,appointment_id,product_id,warehouse_id,shortage_quantity,reason_code,source_document_id)
          VALUES ($1,$2,$3,$4,$5,1,$6,CASE WHEN $5::uuid IS NULL THEN NULL ELSE (SELECT id FROM stock_documents LIMIT 1) END)`,
          [
            ids[index],
            w.ta,
            appointmentId,
            w.p1,
            warehouseId,
            warehouseId ? 'insufficient_stock' : 'no_default_warehouse',
          ],
        );
    });
    expect((await page()).counts.pendingIssues).toBe(3);
    expect((await page('doctor')).counts.pendingIssues).toBe(3);
    for (const actor of ['mgrA', 'mgrB'] as const)
      expect((await page(actor)).counts.pendingIssues).toBe(1);
    const dismissed = await w.post('mgrA', `/inventory/pending-issues/${ids[0]}/dismiss`, {
      reason: 'Reviewed',
    });
    expect(dismissed.status, dismissed.text).toBe(200);
    expect((await page()).counts.pendingIssues).toBe(2);
    expect((await page('mgrA')).counts.pendingIssues).toBe(0);
  });
  it('paginates without gaps and rejects malformed or uncovered cursors and filters', async () => {
    for (const product of [w.p1, w.p2, w.p3]) await level(w.whA, product);
    const first = await page('owner', '?limit=2');
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const last = await page('owner', `?limit=2&cursor=${first.nextCursor}`);
    expect(last.items).toHaveLength(1);
    expect(last.nextCursor).toBeNull();
    expect([...first.items, ...last.items]).toEqual((await page()).items);
    for (const query of [
      'kind=bad',
      'warehouseId=bad',
      'limit=0',
      'limit=51',
      'cursor=bad',
      `cursor=${first.nextCursor}=`,
      `cursor=${cursor([w.whB, w.p1])}`,
      `kind=expiring&cursor=${cursor(['2026-12-01', w.central, w.p1, 'L1'])}`,
    ])
      expect(codeOf(await w.get('mgrA', `${path}?${query}`))).toBe('400 BAD_REQUEST');
    expect(codeOf(await w.get('ownerB', `${path}?cursor=${first.nextCursor}`))).toBe(
      '400 BAD_REQUEST',
    );
  });
});
