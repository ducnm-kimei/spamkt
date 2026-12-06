// S8-10b: exercise real HTTP/logger/audit/outbox, then scan the collected artifacts.
import { fileURLToPath } from 'node:url';
import {
  purchaseOrderSchema,
  purchaseOrderReceiptSchema,
  stockDocumentSchema,
  supplierSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, expect, it } from 'vitest';
import { openDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import type { Reply } from '../support/http.js';
import { config } from '../support/session-http.js';
import { consumptionWorld } from './consumption.fixture.js';

// The shared scanner is plain ESM, with no TS declaration (same loading pattern as log-scan.test).
const scannerPath = fileURLToPath(new URL('../support/log-scan.mjs', import.meta.url));
const { scanLine } = (await import(scannerPath)) as { scanLine(line: string): string[] };
let w: Awaited<ReturnType<typeof consumptionWorld>> | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

it('keeps supplier contacts, free notes, customer phones and clinical data out of inventory outputs', async () => {
  const suffix = uuidv7();
  const phoneDigits = BigInt(`0x${suffix.replaceAll('-', '').slice(-8)}`) % 100000000n;
  const canaries = {
    contact: `INV-CONTACT-${suffix}`,
    email: `inv-${suffix}@example.com`,
    supplierNote: `INV-SUPPLIER-NOTE-${suffix}`,
    documentNote: `INV-DOCUMENT-NOTE-${suffix}`,
    orderNote: `INV-ORDER-NOTE-${suffix}`,
    customer: `INV-CUSTOMER-${suffix}`,
    phone: `+849${phoneDigits.toString().padStart(8, '0')}`,
    supplierPhone: `+849${((phoneDigits + 1n) % 100000000n).toString().padStart(8, '0')}`,
    clinical: `LEAK-SKIN-${suffix}`,
  };
  const logs: string[] = [];
  openDatabase(undefined, config.database, config.platformDatabase);
  const world = await consumptionWorld({
    level: 'debug',
    destination: {
      write: (line) => {
        logs.push(line);
      },
    },
  });
  w = world;
  const ok = (reply: Reply, status: number) => {
    // Never put a response carrying a canary in test failure output.
    expect(reply.status).toBe(status);
    return JSON.parse(reply.text) as unknown;
  };
  await withTenant(world.ta, async (tx) => {
    await tx.execute(
      sql`UPDATE customers SET full_name=${canaries.customer} WHERE id=${world.c1}::uuid`,
    );
  });
  // Contact columns are immutable to spa_app; plant only these fixture values as the tenant owner.
  await asOwnerTenant(world.ta, (client) =>
    client.query(
      'UPDATE appointments SET contact_name=$1,contact_phone_e164=$2 WHERE customer_id=$3',
      [canaries.customer, canaries.phone, world.c1],
    ),
  );
  ok(await world.post('owner', `/customers/${world.c1}/phones`, { phone: canaries.phone }), 201);
  ok(await world.call('owner', 'PATCH', '/tenant', { consentTextVersion: `v-${suffix}` }), 200);
  ok(
    await world.post('owner', `/customers/${world.c1}/consents`, {
      status: 'granted',
      branchId: world.branchA,
    }),
    201,
  );
  ok(
    await world.call('owner', 'PATCH', `/customers/${world.c1}/clinical/profile`, {
      version: 0,
      skinCondition: canaries.clinical,
    }),
    200,
  );
  const clinicalRead = await world.get('owner', `/customers/${world.c1}/clinical`);
  ok(clinicalRead, 200);
  expect(
    clinicalRead.text.includes(canaries.clinical),
    'clinical canary was really persisted and read',
  ).toBe(true);

  const supplier = supplierSchema.parse(
    ok(
      await world.post('owner', '/inventory/suppliers', {
        name: 'Inventory safety supplier',
        contactName: canaries.contact,
        phoneE164: canaries.supplierPhone,
        email: canaries.email,
        note: canaries.supplierNote,
      }),
      201,
    ),
  );
  const authorized = await world.get('doctor', `/inventory/suppliers/${supplier.id}`);
  const catalogue = supplierSchema.parse(ok(authorized, 200));
  for (const field of ['contactName', 'phoneE164', 'email', 'note'] as const)
    expect(catalogue[field] === supplier[field], `authorized supplier ${field}`).toBe(true);
  for (const [field, value] of [
    ['contactName', canaries.contact],
    ['phoneE164', canaries.supplierPhone],
    ['email', canaries.email],
    ['note', canaries.supplierNote],
  ] as const)
    expect(catalogue[field] === value, `persisted supplier ${field}`).toBe(true);

  const order = purchaseOrderSchema.parse(
    ok(
      await world.post('owner', '/inventory/purchase-orders', {
        warehouseId: world.whA,
        supplierId: supplier.id,
        note: canaries.orderNote,
        lines: [{ productId: world.p2, enteredUnit: 'ea', enteredQuantity: '2' }],
      }),
      201,
    ),
  );
  expect(order.note === canaries.orderNote, 'order really received free note').toBe(true);
  ok(
    await world.post('owner', `/inventory/purchase-orders/${order.id}/approve`, {
      expectedVersion: order.version,
    }),
    200,
  );
  const receipt = purchaseOrderReceiptSchema.parse(
    ok(
      await world.post(
        'owner',
        `/inventory/purchase-orders/${order.id}/receipts`,
        {
          note: canaries.documentNote,
          lines: [{ lineId: order.lines[0]!.id, enteredUnit: 'ea', enteredQuantity: '2' }],
        },
        uuidv7(),
      ),
      201,
    ),
  );
  expect(receipt.document.note === canaries.documentNote, 'receipt really received free note').toBe(
    true,
  );
  const consumption = stockDocumentSchema.parse(
    ok(
      await world.post(
        'tech',
        `/inventory/appointments/${world.apptA1}/consumption`,
        {
          warehouseId: world.whA,
          note: canaries.documentNote,
          lines: [{ productId: world.p2, enteredUnit: 'ea', enteredQuantity: '1' }],
        },
        uuidv7(),
      ),
      201,
    ),
  );
  expect(consumption.note === canaries.documentNote).toBe(true);

  const safeResponses: string[] = [];
  for (const path of [
    '/inventory/balances',
    '/inventory/movements',
    '/inventory/alerts',
    `/inventory/appointments/${world.apptA1}/consumption-options`,
    `/inventory/appointments/${world.apptA1}/deduction`,
  ]) {
    const reply = await world.get('owner', path);
    ok(reply, 200);
    safeResponses.push(reply.text);
  }
  for (const [actor, path] of [
    ['sale', `/inventory/suppliers/${supplier.id}`],
    ['ownerB', `/inventory/documents/${consumption.id}`],
    ['tech2', `/inventory/appointments/${world.apptA1}/consumption-options`],
  ] as const) {
    const reply = await world.get(actor, path);
    expect(reply.status).toBe(actor === 'sale' ? 403 : 404);
    safeResponses.push(reply.text);
  }
  const artifacts = await withTenant(
    world.ta,
    async (tx) =>
      (
        await tx.execute<{
          action: string;
          objectId: string;
          audit: unknown;
          outbox: unknown;
          eventType: string;
        }>(sql`SELECT a.action,a.object_id::text AS "objectId",to_jsonb(a) AS audit,
    to_jsonb(o) AS outbox,o.event_type AS "eventType" FROM audit_logs a
    JOIN outbox_events o ON o.tenant_id=a.tenant_id AND o.id=a.outbox_event_id
    WHERE a.action LIKE 'inventory.%' ORDER BY a.created_at,a.id`)
      ).rows,
  );
  expect(artifacts.length).toBeGreaterThan(0);
  for (const [action, objectId] of [
    ['inventory.supplier_changed', supplier.id],
    ['inventory.purchase_order_changed', order.id],
    ['inventory.purchase_order_received', order.id],
    ['inventory.document_posted', receipt.document.id],
    ['inventory.document_posted', consumption.id],
  ])
    expect(
      artifacts.some((row) => row.action === action && row.objectId === objectId),
      action,
    ).toBe(true);
  for (const row of artifacts) expect(row.eventType).toBe(`audit.${row.action}`);
  const audits = await withTenant(
    world.ta,
    async (tx) =>
      (
        await tx.execute(sql`
    SELECT * FROM audit_logs WHERE action LIKE 'inventory.%'`)
      ).rows,
  );
  expect(audits).toHaveLength(artifacts.length);
  // Read inventory outbox independently too: an extra, unlinked event must not escape the scan.
  const outbox = await withTenant(
    world.ta,
    async (tx) =>
      (
        await tx.execute(sql`
    SELECT * FROM outbox_events WHERE event_type LIKE 'audit.inventory.%' OR event_type LIKE 'inventory.%'`)
      ).rows,
  );
  expect(outbox.length).toBeGreaterThanOrEqual(artifacts.length);
  // Non-vacuous logger capture: these are production request-completion records, not synthetic logs.
  const parsed = logs
    .flatMap((chunk) => chunk.split('\n').filter(Boolean))
    .map((line) => JSON.parse(line) as { msg?: string; route?: string });
  expect(
    parsed.filter((line) => line.msg === 'request completed' && line.route?.includes('inventory'))
      .length,
  ).toBeGreaterThan(0);
  const outputs = [
    ...logs.flatMap((chunk) => chunk.split('\n').filter(Boolean)),
    ...artifacts.flatMap((row) => [JSON.stringify(row.audit), JSON.stringify(row.outbox)]),
    ...audits.map((row) => JSON.stringify(row)),
    ...outbox.map((row) => JSON.stringify(row)),
    ...safeResponses,
  ];
  for (const [index, output] of outputs.entries()) {
    expect(scanLine(output), `artifact ${index}: scanner rules`).toEqual([]);
    for (const [name, canary] of Object.entries(canaries))
      expect(output.includes(canary), `artifact ${index}: prohibited ${name}`).toBe(false);
    expect(output.includes(world.customerCanary), `artifact ${index}: fixture customer`).toBe(
      false,
    );
    expect(output.includes(world.c1), `artifact ${index}: customer id`).toBe(false);
  }
}, 90_000);
