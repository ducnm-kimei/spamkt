// S8-09a2: appointment consumption uses the ledger without changing the appointment.
import { stockDocumentSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import { type ConsumptionActor, consumptionWorld } from './consumption.fixture.js';

let world: Awaited<ReturnType<typeof consumptionWorld>>;
let lotNumber = 0;
const pathOf = (id: string) => `/inventory/appointments/${id}/consumption`;
const expectPrivate = (text: string) => {
  expect(text).not.toContain(world.customerCanary);
  expect(text).not.toContain(world.c1);
  expect(text).not.toContain('customerId');
  expect(text).not.toMatch(/\b0\d{9}\b/);
  expect(text).not.toContain('+84901234567');
};
const post = async (
  actor: ConsumptionActor,
  appointmentId: string,
  body: unknown,
  key: string | null = uuidv7(),
) => {
  const reply = await world.post(actor, pathOf(appointmentId), body, key ?? undefined);
  expectPrivate(reply.text);
  return reply;
};
async function receipt(productIds = [world.p1], quantity = '5', expiryDate?: string) {
  const lotCode = `T-${++lotNumber}`;
  const lines = productIds.map((productId) => ({
    productId,
    enteredUnit: productId === world.p1 ? 'ml' : 'ea',
    enteredQuantity: quantity,
    lotCode,
    ...(expiryDate === undefined ? {} : { expiryDate }),
  }));
  const reply = await world.post(
    'owner',
    '/inventory/documents',
    { kind: 'receipt', warehouseId: world.whA, lines },
    uuidv7(),
  );
  expect(reply.status, reply.text).toBe(201);
  return {
    warehouseId: world.whA,
    lines: lines.map((line) => ({ ...line, enteredQuantity: '2' })),
  };
}
const balance = (lotCode: string) =>
  withTenant(world.ta, async (tx) => {
    const { rows } = await tx.execute<{ quantity: string }>(sql`
      SELECT quantity::text AS quantity FROM stock_balances
      WHERE warehouse_id = ${world.whA}::uuid AND product_id = ${world.p1}::uuid
        AND lot_code = ${lotCode}`);
    return rows[0]?.quantity;
  });
const snapshot = () =>
  withTenant(world.ta, async (tx) => {
    const { rows } = await tx.execute<{
      documents: number;
      movements: number;
      balances: unknown[];
      audit: number;
      outbox: number;
    }>(sql`SELECT (SELECT count(*)::int FROM stock_documents) AS documents,
      (SELECT count(*)::int FROM stock_movements) AS movements,
      (SELECT coalesce(jsonb_agg(b ORDER BY warehouse_id, product_id, lot_code), '[]'::jsonb)
        FROM stock_balances b) AS balances,
      (SELECT count(*)::int FROM audit_logs) AS audit,
      (SELECT count(*)::int FROM outbox_events) AS outbox`);
    return rows[0]!;
  });

beforeAll(async () => {
  world = await consumptionWorld();
}, 60_000);
afterAll(async () => {
  await world?.close();
});

describe('appointment consumption posting', () => {
  it('posts signed consumption and a private audit, leaving the appointment unchanged', async () => {
    const body = { ...(await receipt()), note: 'Private consumption note' };
    const before = await world.snapshot(world.apptA1);
    const reply = await post('tech', world.apptA1, body);
    expect(reply.status, reply.text).toBe(201);
    expect(reply.headers['cache-control']).toBe('no-store');
    const document = stockDocumentSchema.parse(json(reply.text));
    expect(document).toMatchObject({
      kind: 'consumption',
      source: 'manual',
      appointmentId: world.apptA1,
      warehouseId: world.whA,
      createdBy: world.actors.tech.userId,
      lines: [{ quantity: '-2.000', kind: 'consumption', lotCode: body.lines[0]!.lotCode }],
    });
    expect(await balance(body.lines[0]!.lotCode)).toBe('3.000');
    const audit = await withTenant(world.ta, async (tx) =>
      tx.execute<{ after: Record<string, unknown>; eventType: string }>(sql`
        SELECT a.after, o.event_type AS "eventType" FROM audit_logs a
        JOIN outbox_events o ON o.id = a.outbox_event_id AND o.tenant_id = a.tenant_id
        WHERE a.action = 'inventory.document_posted' AND a.object_id = ${document.id}::uuid`),
    );
    expect(audit.rows).toEqual([
      {
        eventType: 'audit.inventory.document_posted',
        after: {
          documentId: document.id,
          kind: 'consumption',
          source: 'manual',
          lineCount: 1,
          warehouseIds: [world.whA],
          appointmentId: world.apptA1,
        },
      },
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain(body.note);
    // The only new outbox event is the required audit; no appointment event is emitted.
    expect(await world.snapshot(world.apptA1)).toEqual({ ...before, outbox: before.outbox + 1 });
  });

  it.each([
    ['apptCheckedIn', '201'],
    ['apptCompleted', '201'],
    ['apptConfirmed', '409 APPOINTMENT_NOT_IN_SERVICE'],
  ] as const)('checks the service status for %s', async (appointment, expected) => {
    const body = await receipt();
    const before = await snapshot();
    const reply = await post('tech', world[appointment], body);
    expect(codeOf(reply), reply.text).toBe(expected);
    if (expected !== '201') expect(await snapshot()).toEqual(before);
  });

  it.each(['owner', 'mgrA'] as const)(
    'lets %s consume a product outside the norm',
    async (actor) => {
      const reply = await post(actor, world.apptA1, await receipt([world.p3]));
      expect(reply.status, reply.text).toBe(201);
    },
  );

  it.each([false, true])('rejects non-norm products atomically (mixed=%s)', async (mixed) => {
    const body = await receipt(mixed ? [world.p1, world.p3] : [world.p3]);
    const before = await snapshot();
    expect(codeOf(await post('tech', world.apptA1, body))).toBe('422 PRODUCT_NOT_IN_NORM');
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ['tech2', 'apptA1', '404 NOT_FOUND'],
    ['tech', 'apptA2', '404 NOT_FOUND'],
    ['mgrA', 'apptB', '404 NOT_FOUND'],
    ['mgrB', 'apptA1', '404 NOT_FOUND'],
    ['ownerB', 'apptA1', '404 NOT_FOUND'],
    ['sale', 'apptA1', '403 PERMISSION_DENIED'],
    ['doctor', 'apptA1', '403 PERMISSION_DENIED'],
    ['ownerC', 'apptA1', '403 INVENTORY_DISABLED'],
  ] as const)('enforces %s -> %s as %s', async (actor, appointment, expected) => {
    const body = await receipt();
    const before = await snapshot();
    expect(codeOf(await post(actor, world[appointment], body))).toBe(expected);
    expect(await snapshot()).toEqual(before);
  });

  it('treats a malformed appointment id as missing', async () => {
    const body = await receipt();
    const before = await snapshot();
    expect(codeOf(await post('owner', 'not-a-uuid', body))).toBe('404 NOT_FOUND');
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ['tech', 'whB', '404 NOT_FOUND'],
    ['owner', 'central', '404 NOT_FOUND'],
    ['owner', 'whB', '404 NOT_FOUND'],
    ['tech', 'whArch', '422 WAREHOUSE_ARCHIVED'],
  ] as const)('checks %s warehouse %s as %s', async (actor, warehouse, expected) => {
    const body = { ...(await receipt()), warehouseId: world[warehouse] };
    const before = await snapshot();
    expect(codeOf(await post(actor, world.apptA1, body))).toBe(expected);
    expect(await snapshot()).toEqual(before);
  });

  it('does not expose a foreign-tenant warehouse', async () => {
    const warehouse = await world.post('ownerB', '/inventory/warehouses', {
      name: 'Foreign warehouse',
      branchId: null,
    });
    expect(warehouse.status, warehouse.text).toBe(201);
    const body = { ...(await receipt()), warehouseId: json(warehouse.text).id };
    const before = await snapshot();
    expect(codeOf(await post('owner', world.apptA1, body))).toBe('404 NOT_FOUND');
    expect(await snapshot()).toEqual(before);
  });

  it('rolls back insufficient stock with the failing line number', async () => {
    const body = await receipt();
    body.lines[0]!.enteredQuantity = '6';
    const before = await snapshot();
    const reply = await post('tech', world.apptA1, body);
    expect(codeOf(reply)).toBe('409 INSUFFICIENT_STOCK');
    expect(json(reply.text).lineNo).toBe(1);
    expect(await snapshot()).toEqual(before);
    expect(await balance(body.lines[0]!.lotCode)).toBe('5.000');
  });

  it('serializes concurrent consumptions of one lot without negative stock', async () => {
    const body = await receipt();
    body.lines[0]!.enteredQuantity = '3';
    const replies = await Promise.all([
      post('tech', world.apptA1, body),
      post('tech', world.apptA1, body),
    ]);
    expect(replies.map(codeOf).sort()).toEqual(['201', '409 INSUFFICIENT_STOCK']);
    expect(await balance(body.lines[0]!.lotCode)).toBe('2.000');
  });

  it('replays before checking a closed appointment and rejects changed quantities', async () => {
    const body = await receipt();
    const key = uuidv7();
    const first = await post('tech', world.apptA1, body, key);
    expect(first.status, first.text).toBe(201);
    const beforeReplay = await snapshot();
    const replay = await post('tech', world.apptA1, body, key);
    expect(replay.status, replay.text).toBe(200);
    expect(json(replay.text)).toEqual(json(first.text));
    const changed = { ...body, lines: [{ ...body.lines[0]!, enteredQuantity: '1' }] };
    expect(codeOf(await post('tech', world.apptA1, changed, key))).toBe(
      '409 IDEMPOTENCY_KEY_REUSED',
    );
    await withTenant(world.ta, (tx) =>
      tx.execute(
        sql`UPDATE appointments SET status = 'cancelled' WHERE id = ${world.apptA1}::uuid`,
      ),
    );
    try {
      const closed = await post('tech', world.apptA1, body, key);
      expect(closed.status, closed.text).toBe(200);
      expect(json(closed.text)).toEqual(json(first.text));
      expect(await snapshot()).toEqual(beforeReplay);
    } finally {
      await withTenant(world.ta, (tx) =>
        tx.execute(
          sql`UPDATE appointments SET status = 'in_progress' WHERE id = ${world.apptA1}::uuid`,
        ),
      );
    }
  });

  it('normalizes UUID case for norm membership and idempotency', async () => {
    const body = await receipt();
    const key = uuidv7();
    const first = await post(
      'tech',
      world.apptA1.toUpperCase(),
      {
        ...body,
        warehouseId: body.warehouseId.toUpperCase(),
        lines: body.lines.map((line) => ({ ...line, productId: line.productId.toUpperCase() })),
      },
      key,
    );
    expect(first.status, first.text).toBe(201);
    const replay = await post('tech', world.apptA1, body, key);
    expect(replay.status, replay.text).toBe(200);
    expect(json(replay.text)).toEqual(json(first.text));
  });

  it('shares the idempotency namespace with stock documents and includes actor and appointment', async () => {
    const body = await receipt();
    const key = uuidv7();
    const first = await post('owner', world.apptA1, body, key);
    expect(first.status, first.text).toBe(201);
    const before = await snapshot();
    expect(codeOf(await post('mgrA', world.apptA1, body, key))).toBe('409 IDEMPOTENCY_KEY_REUSED');
    expect(codeOf(await post('owner', world.apptCheckedIn, body, key))).toBe(
      '409 IDEMPOTENCY_KEY_REUSED',
    );
    const otherRoute = await world.post(
      'owner',
      '/inventory/documents',
      { ...body, kind: 'receipt' },
      key,
    );
    expect(codeOf(otherRoute), otherRoute.text).toBe('409 IDEMPOTENCY_KEY_REUSED');
    expect(await snapshot()).toEqual(before);
  });

  it.each([null, '', 'key with spaces', 'x'.repeat(101)])('rejects invalid key %s', async (key) => {
    const body = await receipt();
    const before = await snapshot();
    expect(codeOf(await post('tech', world.apptA1, body, key))).toBe('400 BAD_REQUEST');
    expect(await snapshot()).toEqual(before);
  });

  it.each(['appointmentId', 'kind', 'emptyLines'])('rejects invalid body %s', async (field) => {
    const body = await receipt();
    const raw =
      field === 'emptyLines'
        ? { ...body, lines: [] }
        : { ...body, [field]: field === 'kind' ? 'consumption' : world.apptA1 };
    const before = await snapshot();
    expect(codeOf(await post('tech', world.apptA1, raw))).toBe('400 BAD_REQUEST');
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ['0', 'ml'],
    ['-1', 'ml'],
    ['2', 'xyz'],
  ])('rejects quantity %s and unit %s', async (quantity, unit) => {
    const body = await receipt();
    Object.assign(body.lines[0]!, { enteredQuantity: quantity, enteredUnit: unit });
    const before = await snapshot();
    expect(codeOf(await post('tech', world.apptA1, body))).toBe('422 QUANTITY_INVALID');
    expect(await snapshot()).toEqual(before);
  });

  it('consumes the explicitly chosen later-expiring lot without FEFO', async () => {
    const early = await receipt([world.p1], '5', '2027-06-30');
    const later = await receipt([world.p1], '5', '2027-12-31');
    const reply = await post('tech', world.apptA1, later);
    expect(reply.status, reply.text).toBe(201);
    expect(await balance(early.lines[0]!.lotCode)).toBe('5.000');
    expect(await balance(later.lines[0]!.lotCode)).toBe('3.000');
  });

  it('rolls back the document, movements and balances when audit fails', async () => {
    const body = await receipt();
    const before = await snapshot();
    // The shared world keeps the Nest app private; its writer uses this prototype method.
    const spy = vi.spyOn(AuditWriter.prototype, 'record');
    try {
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      const reply = await post('tech', world.apptA1, body);
      expect(reply.status, reply.text).toBe(500);
      expect(await snapshot()).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });
});
