// S8-12d: pending shortages, scoped HTTP access and atomic one-shot resolution over real RLS.
import { pendingIssuePageSchema, pendingIssueSchema } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { inventoryAutoDeductSubscription } from '../../src/modules/inventory/auto-deduct.consumer.js';
import { openDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { codeOf, config, json } from '../support/session-http.js';
import { consumptionWorld } from './consumption.fixture.js';

let w: Awaited<ReturnType<typeof consumptionWorld>>;
let x: string;
let y: string;
const path = '/inventory/pending-issues';
const rows = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;
const page = async (actor: Parameters<typeof w.get>[0] = 'owner', query = '') => {
  const reply = await w.get(actor, path + query);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(reply.text).not.toContain(w.customerCanary);
  expect(reply.text).not.toContain(w.c1);
  expect(reply.text).not.toContain('customerId');
  expect(reply.text).not.toContain('+84901234567');
  return pendingIssuePageSchema.parse(json(reply.text));
};
const restock = async (warehouseId = w.whA, quantity = '10') => {
  const reply = await w.post(
    'owner',
    '/inventory/documents',
    {
      kind: 'receipt',
      warehouseId,
      lines: [
        {
          productId: w.p1,
          enteredUnit: 'ml',
          enteredQuantity: quantity,
          lotCode: 'L2',
          // Same expiry as the fixture lot L2 (consumption.fixture.ts), so it merges into L2 (Q-95).
          expiryDate: '2027-12-31',
        },
      ],
    },
    uuidv7(),
  );
  expect(reply.status, reply.text).toBe(201);
};
const snapshot = async () => ({
  counts: await rows(sql`SELECT
    (SELECT count(*)::int FROM stock_documents) AS documents,
    (SELECT count(*)::int FROM stock_movements) AS movements,
    (SELECT count(*)::int FROM stock_pending_issue_resolutions) AS resolutions,
    (SELECT count(*)::int FROM audit_logs) AS audits,
    (SELECT count(*)::int FROM outbox_events) AS outbox`),
  balances: await rows(sql`SELECT warehouse_id, product_id, lot_code, quantity::text
    FROM stock_balances ORDER BY warehouse_id, product_id, lot_code`),
});
const retries = () =>
  rows(sql`SELECT id::text, warehouse_id::text AS "warehouseId",
  actor_kind, created_by, source, kind, appointment_id::text AS "appointmentId"
  FROM stock_documents WHERE source = 'auto_retry'`);

beforeEach(async () => {
  openDatabase(undefined, config.database, config.platformDatabase);
  w = await consumptionWorld();
  await asOwnerTenant(w.ta, async (client) => {
    await client.query(
      `INSERT INTO inventory_settings
      (tenant_id, auto_deduct_enabled, auto_deduct_enabled_at, updated_by)
      VALUES ($1, true, '2026-01-01T00:00:00Z', $2)`,
      [w.ta, w.actors.owner.userId],
    );
    for (const id of [w.apptA1, w.apptA2, w.apptB]) {
      await client.query("UPDATE appointments SET status = 'completed' WHERE id = $1", [id]);
      await client.query(
        `INSERT INTO appointment_status_history
        (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
        VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', '2026-01-02T00:00:00Z')`,
        [uuidv7(), w.ta, id],
      );
    }
  });
  for (const appointmentId of [w.apptA1, w.apptA2, w.apptB])
    await inventoryAutoDeductSubscription.handle({
      eventId: uuidv7(),
      tenantId: w.ta,
      data: { appointmentId, customerId: w.c1, serviceId: w.service, branchId: w.branchA },
    });
  const issues = await rows<{ id: string; appointmentId: string; productId: string }>(
    sql`SELECT id::text, appointment_id::text AS "appointmentId", product_id::text AS "productId"
      FROM stock_pending_issues`,
  );
  x = issues.find((i) => i.appointmentId === w.apptA2 && i.productId === w.p1)!.id;
  y = issues.find((i) => i.appointmentId === w.apptB && i.productId === w.p1)!.id;
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await w?.close();
});

describe('pending inventory issues', () => {
  it('lists only shortage metadata and filters by warehouse coverage', async () => {
    const owner = await page();
    expect(owner.items).toHaveLength(3);
    expect(owner.items.find((i) => i.id === x)).toEqual({
      id: x,
      appointmentId: w.apptA2,
      branchId: w.branchA,
      productId: w.p1,
      productCode: 'P1',
      productName: 'Consumption P1',
      baseUnit: 'ml',
      warehouseId: w.whA,
      shortageQuantity: '7.000',
      reasonCode: 'insufficient_stock',
      sourceDocumentId: expect.any(String),
      createdAt: expect.any(String),
      resolution: null,
    });
    expect(owner.items.filter((i) => i.appointmentId === w.apptB)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: y,
          branchId: w.branchB,
          warehouseId: null,
          sourceDocumentId: null,
          shortageQuantity: '10.000',
          reasonCode: 'no_default_warehouse',
        }),
      ]),
    );
    expect((await page('mgrA')).items.map((i) => i.id)).toEqual([x]);
    expect((await page('mgrB')).items).toEqual([]);
    expect((await page('ownerB')).items).toEqual([]);
    expect((await page('owner', `?warehouseId=${w.whA}`)).items.map((i) => i.id)).toEqual([x]);
    expect((await page('mgrB', `?warehouseId=${w.whA}`)).items).toEqual([]);
  });

  it('checks reader permission before the inventory plan', async () => {
    for (const [actor, expected] of [
      ['tech', '403 PERMISSION_DENIED'],
      ['sale', '403 PERMISSION_DENIED'],
      ['ownerC', '403 INVENTORY_DISABLED'],
    ] as const) {
      const reply = await w.get(actor, path);
      expect(codeOf(reply), reply.text).toBe(expected);
    }
  });

  it('paginates by creation time and id, rejecting malformed and invisible cursors', async () => {
    const all = (await page()).items.map((i) => i.id);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const result = await page('owner', `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(result.items).toHaveLength(1);
      seen.push(result.items[0]!.id);
      cursor = result.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(all);
    for (const [actor, query] of [
      ['owner', '?cursor=bad'],
      ['owner', `?cursor=${Buffer.from(uuidv7()).toString('base64url')}`],
      ['mgrA', `?cursor=${Buffer.from(y).toString('base64url')}`],
      ['ownerB', `?cursor=${Buffer.from(x).toString('base64url')}`],
      ['owner', '?status=bad'],
      ['owner', '?warehouseId=bad'],
      ['owner', '?limit=0'],
    ] as const) {
      const reply = await w.get(actor, path + query);
      expect(codeOf(reply), reply.text).toBe('400 BAD_REQUEST');
    }
  });

  it('rolls back the provisional document and resolution when stock is insufficient', async () => {
    const before = await snapshot();
    const reply = await w.post('mgrA', `${path}/${x}/retry`);
    expect(codeOf(reply), reply.text).toBe('409 INSUFFICIENT_STOCK');
    expect(await snapshot()).toEqual(before);
    expect((await page()).items.find((i) => i.id === x)!.resolution).toBeNull();
  });

  it('retries the full shortage from a restocked lot with a system document and user audits', async () => {
    await restock();
    const reply = await w.post('mgrA', `${path}/${x}/retry`);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const issue = pendingIssueSchema.parse(json(reply.text));
    const [doc] = await retries();
    expect(doc).toEqual({
      id: issue.resolution!.documentId,
      warehouseId: w.whA,
      actor_kind: 'system',
      created_by: null,
      source: 'auto_retry',
      kind: 'consumption',
      appointmentId: w.apptA2,
    });
    expect(issue.resolution).toEqual({
      outcome: 'retried',
      documentId: doc!.id,
      reason: null,
      actorUserId: w.actors.mgrA.userId,
      createdAt: expect.any(String),
    });
    expect(
      await rows(sql`SELECT lot_code, quantity::text, entered_unit, entered_quantity::text,
      pending_issue_id::text, appointment_id::text, created_by FROM stock_movements
      WHERE document_id = ${doc!.id}::uuid`),
    ).toEqual([
      {
        lot_code: 'L2',
        quantity: '-7.000',
        entered_unit: 'ml',
        entered_quantity: '7.000',
        pending_issue_id: x,
        appointment_id: w.apptA2,
        created_by: null,
      },
    ]);
    expect(
      await rows(sql`SELECT quantity::text FROM stock_balances
      WHERE warehouse_id = ${w.whA}::uuid AND product_id = ${w.p1}::uuid AND lot_code = 'L2'`),
    ).toEqual([{ quantity: '3.000' }]);
    const audits = await rows(sql`SELECT action, actor_kind, actor_id::text, object_type, a.after
      FROM audit_logs a WHERE object_id IN (${x}::uuid, ${doc!.id}::uuid) ORDER BY action`);
    expect(audits).toEqual([
      {
        action: 'inventory.document_posted',
        actor_kind: 'user',
        actor_id: w.actors.mgrA.userId,
        object_type: 'stock_document',
        after: {
          documentId: doc!.id,
          source: 'auto_retry',
          kind: 'consumption',
          lineCount: 1,
          warehouseIds: [w.whA],
          appointmentId: w.apptA2,
        },
      },
      {
        action: 'inventory.pending_issue_resolved',
        actor_kind: 'user',
        actor_id: w.actors.mgrA.userId,
        object_type: 'stock_pending_issue',
        after: { pendingIssueId: x, outcome: 'retried' },
      },
    ]);
    const before = await snapshot();
    for (const action of ['retry', 'dismiss']) {
      const again = await w.post('owner', `${path}/${x}/${action}`, { reason: 'already handled' });
      expect(codeOf(again), again.text).toBe('409 PENDING_ISSUE_RESOLVED');
    }
    expect(await snapshot()).toEqual(before);
  });

  it.each(['retry', 'dismiss'] as const)(
    'serializes competing retry and %s requests',
    async (action) => {
      await restock();
      const replies = await Promise.all([
        w.post('owner', `${path}/${x}/retry`),
        w.post('mgrA', `${path}/${x}/${action}`, { reason: 'resolved concurrently' }),
      ]);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(codeOf(replies.find((r) => r.status === 409)!)).toBe('409 PENDING_ISSUE_RESOLVED');
      const result = pendingIssueSchema.parse(json(replies.find((r) => r.status === 200)!.text));
      expect(
        await rows(sql`SELECT outcome FROM stock_pending_issue_resolutions
      WHERE pending_issue_id = ${x}::uuid`),
      ).toEqual([{ outcome: result.resolution!.outcome }]);
      expect(await retries()).toHaveLength(result.resolution!.outcome === 'retried' ? 1 : 0);
    },
  );

  it('requires a current default warehouse for a null-warehouse issue, then uses it', async () => {
    const before = await snapshot();
    const missing = await w.post('owner', `${path}/${y}/retry`);
    expect(codeOf(missing), missing.text).toBe('409 DEFAULT_WAREHOUSE_REQUIRED');
    expect(await snapshot()).toEqual(before);
    const set = await w.post('owner', `/inventory/warehouses/${w.whB}/default`, {
      expectedVersion: 1,
    });
    expect(set.status, set.text).toBe(200);
    await restock(w.whB, '10');
    const reply = await w.post('owner', `${path}/${y}/retry`);
    expect(reply.status, reply.text).toBe(200);
    const issue = pendingIssueSchema.parse(json(reply.text));
    expect(issue.resolution!.outcome).toBe('retried');
    expect(await retries()).toMatchObject([{ warehouseId: w.whB, appointmentId: w.apptB }]);
    expect(
      await rows(sql`SELECT sum(-quantity)::text AS quantity FROM stock_movements
      WHERE pending_issue_id = ${y}::uuid`),
    ).toEqual([{ quantity: '10.000' }]);
    // The append-only issue keeps its original warehouse and reason after resolution.
    expect(issue.warehouseId).toBeNull();
    expect((await page('mgrB', '?status=all')).items).toEqual([]);
  });

  it('hides uncovered, foreign, missing and malformed issues for both actions', async () => {
    const before = await snapshot();
    for (const action of ['retry', 'dismiss'])
      for (const [actor, id] of [
        ['mgrA', y],
        ['mgrB', x],
        ['ownerB', x],
        ['owner', 'not-a-uuid'],
        ['owner', uuidv7()],
      ] as const) {
        const reply = await w.post(actor, `${path}/${id}/${action}`, { reason: 'hidden' });
        expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
      }
    expect(await snapshot()).toEqual(before);
  });

  it('checks write permission and plan before resolving an issue', async () => {
    const before = await snapshot();
    for (const action of ['retry', 'dismiss'])
      for (const [actor, expected] of [
        ['tech', '403 PERMISSION_DENIED'],
        ['sale', '403 PERMISSION_DENIED'],
        ['ownerC', '403 INVENTORY_DISABLED'],
      ] as const) {
        const reply = await w.post(actor, `${path}/not-a-uuid/${action}`, {});
        expect(codeOf(reply), reply.text).toBe(expected);
      }
    expect(await snapshot()).toEqual(before);
  });

  it('requires a strict nonempty dismiss reason of at most 500 characters', async () => {
    const before = await snapshot();
    for (const body of [
      {},
      { reason: '' },
      { reason: 'x'.repeat(501) },
      { reason: 'x', extra: true },
    ]) {
      const reply = await w.post('owner', `${path}/${x}/dismiss`, body);
      expect(codeOf(reply), reply.text).toBe('400 BAD_REQUEST');
    }
    expect(await snapshot()).toEqual(before);
  });

  it('dismisses once with a reason, audits only ids and outcome, and filters resolved issues', async () => {
    const reason = 'No further deduction needed';
    const reply = await w.post('mgrA', `${path}/${x}/dismiss`, { reason });
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const issue = pendingIssueSchema.parse(json(reply.text));
    expect(issue.resolution).toEqual({
      outcome: 'dismissed',
      documentId: null,
      reason,
      actorUserId: w.actors.mgrA.userId,
      createdAt: expect.any(String),
    });
    expect(
      await rows(sql`SELECT actor_kind, actor_id::text, object_type, a.after FROM audit_logs a
      WHERE action = 'inventory.pending_issue_resolved' AND object_id = ${x}::uuid`),
    ).toEqual([
      {
        actor_kind: 'user',
        actor_id: w.actors.mgrA.userId,
        object_type: 'stock_pending_issue',
        after: { pendingIssueId: x, outcome: 'dismissed' },
      },
    ]);
    expect((await page('owner', '?status=resolved')).items).toEqual([issue]);
    expect((await page()).items.map((i) => i.id)).not.toContain(x);
    expect((await page('owner', '?status=all')).items).toHaveLength(3);
    expect((await page('mgrA', '?status=resolved')).items).toEqual([issue]);
    expect((await page('mgrB', '?status=resolved')).items).toEqual([]);
    const before = await snapshot();
    for (const action of ['retry', 'dismiss']) {
      const again = await w.post('owner', `${path}/${x}/${action}`, { reason });
      expect(codeOf(again), again.text).toBe('409 PENDING_ISSUE_RESOLVED');
    }
    expect(await snapshot()).toEqual(before);
    expect(await retries()).toEqual([]);
  });

  it.each(['retry', 'dismiss'] as const)(
    'rolls back %s when audit writing fails',
    async (action) => {
      await restock();
      const before = await snapshot();
      vi.spyOn(AuditWriter.prototype, 'record').mockRejectedValueOnce(new Error('AUDIT_FAILED'));
      const reply = await w.post('owner', `${path}/${x}/${action}`, { reason: 'test' });
      expect(reply.status, reply.text).toBe(500);
      expect(await snapshot()).toEqual(before);
    },
  );
});
