import { describe, expect, it } from 'vitest';
import type { components } from '../lib/api/schema';
import {
  buildPurchaseOrderCreate,
  buildPurchaseOrderUpdate,
  newPurchaseOrderLine,
  purchaseOrderDraft,
  purchaseOrderPreview,
  type PurchaseOrderCatalogs,
  type PurchaseOrderDetail,
} from '../lib/inventory/purchase-order-form';

const uid = (n: number) => `0190b2ca-0000-7000-8000-${String(n).padStart(12, '0')}`;
const at = '2026-12-01T01:00:00Z';
const product: components['schemas']['ProductDto'] = {
  id: uid(1),
  code: 'SP-01',
  name: 'Tinh chất',
  imageUrl: null,
  hasImage: false,
  category: null,
  kind: 'retail',
  baseUnit: 'ml',
  units: [{ id: uid(2), name: 'Chai', factor: '12.500000' }],
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
};
const supplier: components['schemas']['SupplierDto'] = {
  id: uid(3),
  name: 'An Tâm',
  contactName: null,
  phoneE164: null,
  email: null,
  note: null,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
};
const warehouse: components['schemas']['WarehouseDto'] = {
  id: uid(4),
  name: 'Kho chính',
  branchId: null,
  isDefault: true,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
};
const catalogs: PurchaseOrderCatalogs = {
  products: [product],
  suppliers: [supplier],
  warehouses: [warehouse],
};
const line = {
  key: 'row',
  productId: product.id,
  unit: 'Chai',
  factor: '12.500000',
  quantity: '2,5',
};
const input = { supplierId: supplier.id, warehouseId: warehouse.id, note: '', lines: [line] };
const order: PurchaseOrderDetail = {
  id: uid(5),
  tenantId: uid(6),
  code: 'DH-261201-AAAA',
  status: 'draft',
  supplierId: supplier.id,
  warehouseId: warehouse.id,
  note: 'Giao buổi sáng',
  createdBy: uid(7),
  approvedBy: null,
  approvedAt: null,
  cancelledBy: null,
  cancelledAt: null,
  cancelReason: null,
  closedShort: false,
  closeReason: null,
  completedAt: null,
  version: 3,
  createdAt: at,
  updatedAt: at,
  lineCount: 1,
  lines: [
    {
      id: uid(8),
      lineNo: 1,
      productId: product.id,
      orderedUnit: 'Chai',
      orderedUnitFactor: '12.500000',
      orderedEnteredQuantity: '2.500',
      orderedQuantity: '31.250',
      receivedQuantity: '0.000',
    },
  ],
};

describe('purchase-order draft model', () => {
  it('creates only the generated request fields and preserves entered units and quantities', () => {
    expect(newPurchaseOrderLine('new')).toEqual({
      key: 'new',
      productId: '',
      unit: '',
      factor: '',
      quantity: '',
    });
    expect(buildPurchaseOrderCreate({ ...input, note: 'Giao sáng' }, catalogs)).toEqual({
      ok: true,
      body: {
        supplierId: supplier.id,
        warehouseId: warehouse.id,
        note: 'Giao sáng',
        lines: [{ productId: product.id, enteredUnit: 'Chai', enteredQuantity: '2.5' }],
      },
    });
    expect(purchaseOrderPreview(line)).toEqual({ ok: true, quantity: '31.250' });
  });

  it.each(['.001', ',001', '0.001', '0,001', '99999999999,999'])(
    'accepts exact positive base quantity %s',
    (quantity) => {
      const row = { ...line, quantity, unit: 'ml', factor: '1' };
      expect(buildPurchaseOrderCreate({ ...input, lines: [row] }, catalogs).ok).toBe(true);
    },
  );

  it.each([
    '0',
    '0.000',
    '-1',
    '+1',
    '1e3',
    'NaN',
    'Infinity',
    '0.0001',
    '1,2345',
    '1.000',
    '1.000.000',
    '1 000',
    '1\u00a0000',
    '1,000.00',
    '1.000,00',
    '100000000000',
    '',
    '.',
  ])('rejects invalid, grouped or out-of-range quantity %j', (quantity) => {
    const result = buildPurchaseOrderCreate(
      { ...input, lines: [{ ...line, quantity, unit: 'ml', factor: '1' }] },
      catalogs,
    );
    expect(result).toEqual({ ok: false, errors: { 'row.quantity': 'quantity' } });
  });

  it('rejects inexact conversion and overflows without rounding', () => {
    const small = { ...product, units: [{ id: uid(2), name: 'Giọt', factor: '0.001000' }] };
    const row = { ...line, unit: 'Giọt', factor: '0.001000', quantity: '0,001' };
    expect(purchaseOrderPreview(row)).toEqual({ ok: false, error: 'INEXACT' });
    expect(
      buildPurchaseOrderCreate({ ...input, lines: [row] }, { ...catalogs, products: [small] }),
    ).toEqual({ ok: false, errors: { 'row.quantity': 'quantity' } });
    expect(
      buildPurchaseOrderCreate(
        { ...input, lines: [{ ...line, quantity: '99999999999,999' }] },
        catalogs,
      ).ok,
    ).toBe(false);
  });

  it.each(['supplierId', 'warehouseId'] as const)(
    'rejects malformed or unavailable %s',
    (field) => {
      for (const value of ['not-a-uuid', uid(99), '']) {
        const result = buildPurchaseOrderCreate({ ...input, [field]: value }, catalogs);
        expect(result).toEqual({
          ok: false,
          errors: { [field]: field === 'supplierId' ? 'supplier' : 'warehouse' },
        });
      }
    },
  );

  it('rejects malformed product UUIDs, unknown units and case-insensitive duplicate products', () => {
    expect(
      buildPurchaseOrderCreate({ ...input, lines: [{ ...line, productId: 'bad' }] }, catalogs),
    ).toEqual({ ok: false, errors: { 'row.productId': 'product' } });
    expect(
      buildPurchaseOrderCreate({ ...input, lines: [{ ...line, unit: 'Hộp' }] }, catalogs),
    ).toEqual({ ok: false, errors: { 'row.unit': 'unit' } });
    expect(
      buildPurchaseOrderCreate(
        {
          ...input,
          lines: [line, { ...line, key: 'second', productId: product.id.toUpperCase() }],
        },
        catalogs,
      ),
    ).toEqual({ ok: false, errors: { 'second.productId': 'duplicateProduct' } });
  });

  it.each([0, 1, 100, 101])('checks the %i-line boundary', (count) => {
    const products = Array.from({ length: count }, (_, n) => ({ ...product, id: uid(100 + n) }));
    const lines = products.map((p, n) => ({ ...line, key: `line-${n}`, productId: p.id }));
    const result = buildPurchaseOrderCreate({ ...input, lines }, { ...catalogs, products });
    expect(result.ok).toBe(count >= 1 && count <= 100);
    if (!result.ok)
      expect(result.errors).toEqual({ lines: count === 0 ? 'noLines' : 'tooManyLines' });
  });

  it.each(['a'.repeat(1000), '🌿'.repeat(1000)])('accepts a 1000-code-point note', (note) => {
    const result = buildPurchaseOrderCreate({ ...input, note }, catalogs);
    expect(result.ok && result.body.note).toBe(note);
  });
  it.each(['a'.repeat(1001), '🌿'.repeat(1001), 'a\u0000', '\ud800'])(
    'rejects invalid note text',
    (note) => {
      expect(buildPurchaseOrderCreate({ ...input, note }, catalogs)).toEqual({
        ok: false,
        errors: { note: 'note' },
      });
    },
  );

  it('requires active references on create, without replacing an archived choice', () => {
    for (const field of ['suppliers', 'warehouses', 'products'] as const) {
      const archived = {
        ...catalogs,
        [field]: catalogs[field].map((p) => ({ ...p, status: 'archived' })),
      } as PurchaseOrderCatalogs;
      expect(buildPurchaseOrderCreate(input, archived).ok).toBe(false);
      expect(input.lines[0]).toBe(line);
    }
    expect(
      buildPurchaseOrderCreate(
        {
          ...input,
          supplierId: supplier.id.toUpperCase(),
          warehouseId: warehouse.id.toUpperCase(),
        },
        catalogs,
      ).ok,
    ).toBe(true);
  });

  it('seeds saved snapshots as decimal input without turning API decimals into grouped input', () => {
    const draft = purchaseOrderDraft(order);
    expect(draft.lines[0]).toEqual({
      key: uid(8),
      productId: product.id,
      unit: 'Chai',
      factor: '12.500000',
      quantity: '2,500',
    });
    expect(purchaseOrderPreview(draft.lines[0]!)).toEqual({ ok: true, quantity: '31.250' });
    expect(order.lines[0]!.orderedEnteredQuantity).toBe('2.500');
  });

  it('sends only changed note/lines with version >= 1; supplier and warehouse remain immutable', () => {
    const draft = purchaseOrderDraft(order);
    expect(
      buildPurchaseOrderUpdate(
        { ...draft, supplierId: uid(99), warehouseId: uid(98), note: '' },
        order,
        catalogs,
      ),
    ).toEqual({ ok: true, body: { expectedVersion: 3, note: null } });
    expect(
      buildPurchaseOrderUpdate(
        { ...draft, lines: [{ ...draft.lines[0]!, quantity: '3,000' }] },
        order,
        catalogs,
      ),
    ).toEqual({
      ok: true,
      body: {
        expectedVersion: 3,
        lines: [{ productId: product.id, enteredUnit: 'Chai', enteredQuantity: '3.000' }],
      },
    });
  });

  it('rejects an unchanged or semantically identical update', () => {
    const draft = purchaseOrderDraft(order);
    expect(buildPurchaseOrderUpdate(draft, order, catalogs)).toEqual({
      ok: false,
      errors: { form: 'noChanges' },
    });
    expect(
      buildPurchaseOrderUpdate(
        {
          ...draft,
          lines: [
            {
              ...draft.lines[0]!,
              quantity: '02,5',
              productId: product.id.toUpperCase(),
              unit: 'CHAI',
            },
          ],
        },
        order,
        catalogs,
      ),
    ).toEqual({ ok: false, errors: { form: 'noChanges' } });
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects version %s', (version) => {
    expect(
      buildPurchaseOrderUpdate(
        { ...purchaseOrderDraft(order), note: 'Mới' },
        { ...order, version },
        catalogs,
      ),
    ).toEqual({ ok: false, errors: { form: 'version' } });
  });
  it.each(['approved', 'partially_received', 'completed', 'cancelled'] as const)(
    'rejects editing %s',
    (status) => {
      expect(
        buildPurchaseOrderUpdate(
          { ...purchaseOrderDraft(order), note: 'Mới' },
          { ...order, status },
          catalogs,
        ),
      ).toEqual({ ok: false, errors: { form: 'notEditable' } });
    },
  );

  it('requires explicit current-unit selection if a saved factor changed', () => {
    const draft = purchaseOrderDraft(order);
    const changedCatalogs = {
      ...catalogs,
      products: [{ ...product, units: [{ ...product.units[0]!, factor: '25.000000' }] }],
    };
    const updated = { ...draft, lines: [{ ...draft.lines[0]!, quantity: '3' }] };
    expect(buildPurchaseOrderUpdate(updated, order, changedCatalogs)).toEqual({
      ok: false,
      errors: { [`${uid(8)}.unit`]: 'unitChanged' },
    });
    expect(
      buildPurchaseOrderUpdate(
        { ...updated, lines: [{ ...updated.lines[0]!, factor: '25.000000' }] },
        order,
        changedCatalogs,
      ).ok,
    ).toBe(true);
    expect(
      buildPurchaseOrderUpdate({ ...draft, note: 'Chỉ đổi ghi chú' }, order, changedCatalogs),
    ).toEqual({ ok: true, body: { expectedVersion: 3, note: 'Chỉ đổi ghi chú' } });
  });

  it('keeps archived immutable references for note-only PATCH and requires replacement for changed product lines', () => {
    const draft = purchaseOrderDraft(order);
    const archived = {
      products: [{ ...product, status: 'archived' as const }],
      suppliers: [{ ...supplier, status: 'archived' as const }],
      warehouses: [{ ...warehouse, status: 'archived' as const }],
    };
    expect(buildPurchaseOrderUpdate({ ...draft, note: 'Mới' }, order, archived)).toEqual({
      ok: true,
      body: { expectedVersion: 3, note: 'Mới' },
    });
    expect(
      buildPurchaseOrderUpdate(
        { ...draft, lines: [{ ...draft.lines[0]!, quantity: '3' }] },
        order,
        archived,
      ),
    ).toEqual({ ok: false, errors: { [`${uid(8)}.productId`]: 'productArchived' } });
  });
});
