// @vitest-environment node
import { assert, describe, expect, it } from 'vitest';
import {
  inventorySettingsSchema,
  normSetSchema,
  purchaseOrderPageSchema,
  purchaseOrderReceiptLotSchema,
  purchaseOrderSchema,
  supplierPageSchema,
  warehousePageSchema,
} from '@spamkt/shared';
import type { components } from '../lib/api/schema';
import { appointmentsFixture } from './ui-shots-appointments-fixtures.mjs';
import { SETTINGS_FIXTURE_PATTERNS, settingsFixture } from './ui-shots-settings-fixtures.mjs';

type Dto = components['schemas'];
type SupplierChoicePage = Pick<Dto['SupplierPageDto'], 'nextCursor'> & {
  items: Pick<Dto['SupplierDto'], 'id' | 'name' | 'status'>[];
};
// Screenshot choices expose only the supplier fields needed by the order form.
const supplierChoicesSchema = supplierPageSchema
  .extend({
    items: supplierPageSchema.shape.items.element
      .pick({ id: true, name: true, status: true })
      .strict()
      .array(),
  })
  .strict();
const firstId = '0199f000-0000-7000-8000-00000000c501';
const branchPath = (branchId: string, resource: string) => `/api/branches/${branchId}/${resource}`;
const productId = '0199f000-0000-7000-8000-00000000c541';
const purchaseOrdersPath = '/api/inventory/purchase-orders';
const orderIds = {
  draft: '0199f000-0000-7000-8000-00000000c701',
  partially_received: '0199f000-0000-7000-8000-00000000c702',
  approved: '0199f000-0000-7000-8000-00000000c703',
  completed: '0199f000-0000-7000-8000-00000000c704',
  cancelled: '0199f000-0000-7000-8000-00000000c705',
} as const;
const centralWarehouse: Dto['WarehouseDto'] = {
  id: '0199f000-0000-7000-8000-00000000c721',
  branchId: null,
  name: 'Kho tổng mẫu',
  isDefault: true,
  status: 'active',
  archivedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  version: 1,
};
const receiptLotPath = (orderId: string, selectedProductId: string, lotCode: string) =>
  `${purchaseOrdersPath}/${orderId}/receipt-lot?${new URLSearchParams({
    productId: selectedProductId,
    lotCode,
  })}`;

describe('ui-shots settings fixture', () => {
  it('returns tenant booking settings with four templates', () => {
    const result = settingsFixture('/api/tenant/booking', 'GET');
    expect(result?.status).toBe(200);
    expect(result?.body).toMatchObject({
      publicEnabled: true,
      consentTextVersion: 'v1',
      messageTemplates: {
        confirmed: expect.objectContaining({ isDefault: true }),
        proposed: expect.objectContaining({ isDefault: true }),
        received: expect.objectContaining({ isDefault: true }),
        rejected: expect.objectContaining({ isDefault: false }),
      },
    });
    expect(
      Object.keys((result?.body as { messageTemplates: object }).messageTemplates),
    ).toHaveLength(4);
  });

  it('echoes branch ids while keeping branch settings otherwise identical', () => {
    const first = settingsFixture(branchPath(firstId, 'booking-settings'), 'GET');
    const secondId = '0199f000-0000-7000-8000-00000000c502';
    const second = settingsFixture(branchPath(secondId, 'booking-settings'), 'GET');
    expect(first?.status).toBe(200);
    expect(second?.status).toBe(200);
    const firstSettings = first?.body as Dto['BranchBookingSettingsDto'];
    expect(firstSettings.branchId).toBe(firstId);
    expect(second?.body).toEqual({ ...firstSettings, branchId: secondId });

    expect(firstSettings.openingHours).toEqual(
      [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensAt: '08:00', closesAt: '20:00' })),
    );
    expect(firstSettings).toMatchObject({
      closures: [expect.objectContaining({ date: expect.any(String), reason: expect.any(String) })],
      maxAdvanceDays: 30,
      minLeadMinutes: 60,
      slotStepMinutes: 30,
      version: 1,
    });
  });

  it('returns services with archived and doctor-required cases and three active staff entries', () => {
    const services = settingsFixture('/api/services?includeArchived=true', 'GET');
    const skills = settingsFixture(branchPath(firstId, 'staff-skills'), 'GET');
    expect(services?.status).toBe(200);
    const serviceItems = (services?.body as Dto['BookingServiceListDto']).items;
    expect(serviceItems).toHaveLength(4);
    expect(serviceItems.filter(({ status }) => status === 'archived')).toHaveLength(1);
    expect(serviceItems.filter(({ requiresDoctor }) => requiresDoctor)).toHaveLength(1);
    expect(serviceItems.filter(({ priceVnd }) => priceVnd !== null)).toHaveLength(2);
    expect(skills?.status).toBe(200);
    const staff = (skills?.body as Dto['StaffSkillsListDto']).items;
    expect(staff).toHaveLength(3);
    expect(staff.every(({ status }) => status === 'active')).toBe(true);
    expect(staff.filter(({ isDoctor }) => isDoctor)).toHaveLength(1);
    const branchServices = settingsFixture(branchPath(firstId, 'services'), 'GET');
    const branchServiceIds = new Set(
      (branchServices?.body as Dto['BranchServiceListDto']).items.map(({ service }) => service.id),
    );
    expect(
      staff.every(
        ({ serviceIds }) =>
          serviceIds.length > 0 && serviceIds.every((id) => branchServiceIds.has(id)),
      ),
    ).toBe(true);
  });

  it.each(['services', 'resources'] as const)(
    'delegates branch %s to the appointments fixture',
    (resource) => {
      const path = branchPath(firstId, resource);
      expect(settingsFixture(path, 'GET')).toEqual(appointmentsFixture(path, 'GET'));
    },
  );

  it.each([
    ['/api/tenant/booking', 'PATCH'],
    [branchPath(firstId, 'booking-settings'), 'PUT'],
    ['/api/services', 'POST'],
    ['/api/inventory/services', 'POST'],
    ['/api/inventory/services/0199f000-0000-7000-8000-00000000c511/norms', 'PUT'],
    ['/api/inventory/warehouses', 'DELETE'],
  ])('rejects non-GET requests with a fixed read-only response: %s %s', (path, method) => {
    expect(settingsFixture(path, method)).toEqual({
      status: 409,
      body: { code: 'UI_SHOTS_READ_ONLY' },
    });
  });

  it('returns not found for unmatched GET paths and exposes the fixture request patterns', () => {
    expect(settingsFixture('/api/tenant/unknown', 'GET')).toEqual({
      status: 404,
      body: { code: 'UI_SHOTS_NOT_FOUND' },
    });
    expect(SETTINGS_FIXTURE_PATTERNS).toEqual([
      '**/api/tenant/booking',
      '**/api/branches/*/booking-settings',
      '**/api/branches/*/staff-skills',
      '**/api/services**',
      '**/api/branches/*/services',
      '**/api/branches/*/resources',
      '**/api/inventory/**',
    ]);
  });

  it('returns only inventory service fields with search, archived status and UUID pagination', () => {
    const first = settingsFixture('/api/inventory/services?limit=1', 'GET');
    assert(first, 'Expected inventory services fixture');
    expect(first.status).toBe(200);
    const body = first.body as Dto['InventoryServicesDto'];
    expect(body).toEqual({
      items: [
        {
          id: '0199f000-0000-7000-8000-00000000c511',
          name: 'Chăm sóc da cơ bản',
          status: 'active',
        },
      ],
      nextCursor: '0199f000-0000-7000-8000-00000000c511',
    });
    const rest = settingsFixture(`/api/inventory/services?cursor=${body.nextCursor}`, 'GET');
    assert(rest, 'Expected next inventory services page');
    const remaining = rest.body as Dto['InventoryServicesDto'];
    expect(remaining.items).toHaveLength(3);
    expect(remaining.items.at(-1)?.status).toBe('archived');
    expect(remaining.nextCursor).toBeNull();
    const searched = settingsFixture(
      `/api/inventory/services?q=${encodeURIComponent(' DA NÂNG CAO ')}`,
      'GET',
    );
    assert(searched, 'Expected filtered inventory services fixture');
    expect((searched.body as Dto['InventoryServicesDto']).items).toEqual([
      {
        id: '0199f000-0000-7000-8000-00000000c514',
        name: 'Chăm sóc da nâng cao',
        status: 'archived',
      },
    ]);
  });

  it('provides deterministic API-shaped recipes and the inventory availability probe', () => {
    const path = '/api/inventory/services/0199f000-0000-7000-8000-00000000c511/norms';
    const recipe = settingsFixture(path, 'GET');
    assert(recipe, 'Expected inventory recipe fixture');
    expect(recipe.status).toBe(200);
    expect(normSetSchema.parse(recipe.body)).toMatchObject({
      serviceId: '0199f000-0000-7000-8000-00000000c511',
      version: 1,
      lines: [expect.objectContaining({ productName: 'Serum phục hồi', quantity: '5.000' })],
    });
    expect(settingsFixture(path, 'GET')).toEqual(recipe);
    expect(settingsFixture('/api/inventory/warehouses?limit=1', 'GET')).toEqual({
      status: 200,
      body: { items: [centralWarehouse], nextCursor: centralWarehouse.id },
    });
    const missing = settingsFixture('/api/inventory/services/missing/norms', 'GET');
    assert(missing, 'Expected missing inventory recipe response');
    expect(missing.status).toBe(404);
  });

  it('returns a complete product DTO for the existing recipe line and its catalog lookup', () => {
    const catalog = settingsFixture('/api/inventory/products', 'GET');
    assert(catalog, 'Expected product catalog fixture');
    expect(catalog.status).toBe(200);
    const body = catalog.body as Dto['ProductPageDto'];
    const product: Dto['ProductDto'] = {
      id: '0199f000-0000-7000-8000-00000000c541',
      code: 'VT-001',
      name: 'Serum phục hồi',
      kind: 'consumable',
      status: 'active',
      baseUnit: 'ml',
      category: 'Chăm sóc da',
      units: [
        {
          id: '0199f000-0000-7000-8000-00000000c641',
          name: 'chai',
          factor: '100.000000',
        },
      ],
      archivedAt: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      version: 1,
    };
    expect(body.items.find(({ id }) => id === product.id)).toEqual(product);
    expect(settingsFixture(`/api/inventory/products/${product.id}`, 'GET')).toEqual({
      status: 200,
      body: product,
    });
    const recipeResponse = settingsFixture(
      '/api/inventory/services/0199f000-0000-7000-8000-00000000c511/norms',
      'GET',
    );
    assert(recipeResponse, 'Expected inventory recipe response');
    const recipe = normSetSchema.parse(recipeResponse.body);
    expect(recipe.lines[0]).toMatchObject({
      productId: product.id,
      productCode: product.code,
      productName: product.name,
      productStatus: product.status,
      baseUnit: product.baseUnit,
    });
    expect(settingsFixture('/api/inventory/products', 'GET')).toEqual(catalog);
  });

  it.each([
    ['q', '  vT-001  ', ['VT-001']],
    ['q', '  sErUm PHỤC HỒI  ', ['VT-001']],
    ['q', '  SERUM  ', ['VT-001', 'SP-001', 'VT-OLD']],
    ['q', '  không tồn tại  ', []],
    ['code', '  vT-001  ', ['VT-001']],
    ['name', '  PHỤC HỒI  ', ['VT-001']],
  ] as const)(
    'filters catalog %s using trimmed code and name searches: %s',
    (key, query, codes) => {
      const result = settingsFixture(
        `/api/inventory/products?${new URLSearchParams({ [key]: query })}`,
        'GET',
      );
      assert(result, 'Expected filtered product catalog fixture');
      expect(result.status).toBe(200);
      const body = result.body as Dto['ProductPageDto'];
      expect(body.items.map(({ code }) => code)).toEqual(codes);
      expect(body.nextCursor).toBeNull();
    },
  );

  it('caps active consumable pages at 50 and excludes retail and archived products on page two', () => {
    const path = '/api/inventory/products?kind=consumable&status=active';
    const result = settingsFixture(`${path}&limit=999`, 'GET');
    assert(result, 'Expected first active consumables page');
    expect(result.status).toBe(200);
    const first = result.body as Dto['ProductPageDto'];
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toBe(first.items.at(-1)?.id);
    expect(settingsFixture(path, 'GET')).toEqual(result);
    expect(settingsFixture(`${path}&q=%20%20`, 'GET')).toEqual(result);

    const next = settingsFixture(`${path}&cursor=${first.nextCursor}&limit=999`, 'GET');
    assert(next, 'Expected second active consumables page');
    expect(next.status).toBe(200);
    const second = next.body as Dto['ProductPageDto'];
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).toBe('0199f000-0000-7000-8000-00000000c573');
    expect(second.nextCursor).toBeNull();
    const items = [...first.items, ...second.items];
    expect(items.every(({ kind, status }) => kind === 'consumable' && status === 'active')).toBe(
      true,
    );
    expect(new Set(items.map(({ id }) => id)).size).toBe(51);
    expect(items.map(({ code }) => code)).not.toContain('SP-001');
    expect(items.map(({ code }) => code)).not.toContain('VT-OLD');
    expect(settingsFixture(`${path}&cursor=${second.items[0]?.id}`, 'GET')).toEqual({
      status: 200,
      body: { items: [], nextCursor: null },
    });
  });

  it('keeps search filters on the second UUID cursor page', () => {
    const path = '/api/inventory/products?kind=consumable&status=active&q=%20vT-%20&limit=2';
    const firstResponse = settingsFixture(path, 'GET');
    assert(firstResponse, 'Expected first filtered product page');
    const first = firstResponse.body as Dto['ProductPageDto'];
    expect(first.items.map(({ code }) => code)).toEqual(['VT-001', 'VT-002']);
    expect(first.nextCursor).toBe('0199f000-0000-7000-8000-00000000c542');
    const secondResponse = settingsFixture(`${path}&cursor=${first.nextCursor}`, 'GET');
    assert(secondResponse, 'Expected second filtered product page');
    const second = secondResponse.body as Dto['ProductPageDto'];
    expect(second.items.map(({ code }) => code)).toEqual(['VT-003', 'VT-004']);
    expect(second.nextCursor).toBe('0199f000-0000-7000-8000-00000000c544');
  });

  it('treats status=all as omitted on the first and cursor product pages', () => {
    const firstPath = '/api/inventory/products?limit=50';
    const allFirstPath = '/api/inventory/products?status=all&limit=50';
    const first = settingsFixture(firstPath, 'GET');
    const allFirst = settingsFixture(allFirstPath, 'GET');
    assert(first, 'Expected first unfiltered product page');
    assert(allFirst, 'Expected first status=all product page');
    expect(first.status).toBe(200);
    expect(allFirst.status).toBe(200);
    expect(allFirst.body).toEqual(first.body);

    const firstBody = first.body as Dto['ProductPageDto'];
    const currentProduct = firstBody.items.find(
      ({ id }) => id === '0199f000-0000-7000-8000-00000000c541',
    );
    assert(currentProduct, 'Expected the existing chai product on the first page');
    expect(currentProduct.units).toContainEqual({
      id: '0199f000-0000-7000-8000-00000000c641',
      name: 'chai',
      factor: '100.000000',
    });
    assert(firstBody.nextCursor, 'Expected a cursor after the first product page');

    const cursorQuery = new URLSearchParams({ cursor: firstBody.nextCursor, limit: '50' });
    const second = settingsFixture(`/api/inventory/products?${cursorQuery}`, 'GET');
    const allSecond = settingsFixture(`/api/inventory/products?status=all&${cursorQuery}`, 'GET');
    assert(second, 'Expected the next unfiltered product page');
    assert(allSecond, 'Expected the next status=all product page');
    expect(second.status).toBe(200);
    expect(allSecond.status).toBe(200);
    expect(allSecond.body).toEqual(second.body);
    expect((second.body as Dto['ProductPageDto']).items).toContainEqual(
      expect.objectContaining({ code: 'VT-OLD', status: 'archived' }),
    );
  });

  it.each([
    ['retail', 'active', 'SP-001'],
    ['consumable', 'archived', 'VT-OLD'],
  ])('keeps a complete %s / %s catalog entry available', (kind, status, code) => {
    const result = settingsFixture(`/api/inventory/products?kind=${kind}&status=${status}`, 'GET');
    assert(result, 'Expected filtered product catalog fixture');
    expect(result.status).toBe(200);
    const body = result.body as Dto['ProductPageDto'];
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toEqual({
      id: expect.any(String),
      code,
      name: expect.any(String),
      kind,
      status,
      baseUnit: expect.any(String),
      category: expect.any(String),
      units: expect.any(Array),
      archivedAt: status === 'archived' ? '2026-11-02T00:00:00.000Z' : null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: expect.any(String),
      version: 1,
    });
    expect(body.nextCursor).toBeNull();
  });

  it.each(['missing', '0199f000-0000-7000-8000-00000000ffff'])(
    'returns 404 for missing product GETs: %s',
    (productId) => {
      expect(settingsFixture(`/api/inventory/products/${productId}`, 'GET')).toEqual({
        status: 404,
        body: { code: 'UI_SHOTS_NOT_FOUND' },
      });
    },
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'rejects every product write method: %s',
    (method) => {
      for (const path of [
        '/api/inventory/products',
        '/api/inventory/products/0199f000-0000-7000-8000-00000000c541',
        '/api/inventory/products/missing',
      ]) {
        expect(settingsFixture(path, method)).toEqual({
          status: 409,
          body: { code: 'UI_SHOTS_READ_ONLY' },
        });
      }
    },
  );

  it('returns deterministic supplier choices without contact or phone fields', () => {
    const path = '/api/inventory/suppliers?status=active&limit=50';
    const response = settingsFixture(path, 'GET');
    assert(response, 'Expected supplier catalog fixture');
    expect(response.status).toBe(200);
    const body: SupplierChoicePage = supplierChoicesSchema.parse(response.body);
    expect(body.items.length).toBeGreaterThan(1);
    expect(body.nextCursor).toBeNull();
    expect(new Set(body.items.map(({ id }) => id)).size).toBe(body.items.length);
    for (const supplier of body.items) {
      expect(supplier.status).toBe('active');
      expect(Object.keys(supplier).sort()).toEqual(['id', 'name', 'status']);
    }
    expect(settingsFixture(path, 'GET')).toEqual(response);
  });

  it('returns active central warehouses for the screenshot owner with all scope', () => {
    const path = '/api/inventory/warehouses?status=active&limit=50';
    const response = settingsFixture(path, 'GET');
    assert(response, 'Expected warehouse catalog fixture');
    expect(response.status).toBe(200);
    const body: Dto['WarehousePageDto'] = warehousePageSchema.parse(response.body);
    expect(body.items.length).toBeGreaterThan(1);
    expect(body.items[0]).toEqual(centralWarehouse);
    expect(body.nextCursor).toBeNull();
    expect(new Set(body.items.map(({ id }) => id)).size).toBe(body.items.length);
    expect(
      body.items.every(
        ({ branchId, status, archivedAt }) =>
          branchId === null && status === 'active' && archivedAt === null,
      ),
    ).toBe(true);
    expect(settingsFixture(path, 'GET')).toEqual(response);
  });

  it('returns deterministic inventory settings validated by the shared schema', () => {
    const path = '/api/inventory/settings';
    const response = settingsFixture(path, 'GET');
    assert(response, 'Expected inventory settings fixture');
    expect(response.status).toBe(200);
    expect(inventorySettingsSchema.parse(response.body)).toEqual({
      autoDeductEnabled: false,
      autoDeductEnabledAt: null,
      expiryAlertDays: 30,
      requireSecondApprover: false,
      version: 1,
    });
    expect(settingsFixture(path, 'GET')).toEqual(response);
  });

  it('returns a deterministic five-state purchase-order page with valid catalog references', () => {
    const response = settingsFixture(purchaseOrdersPath, 'GET');
    const suppliers = settingsFixture('/api/inventory/suppliers', 'GET');
    const warehouses = settingsFixture('/api/inventory/warehouses', 'GET');
    assert(response, 'Expected purchase-order page fixture');
    assert(suppliers, 'Expected supplier catalog fixture');
    assert(warehouses, 'Expected warehouse catalog fixture');
    expect(response.status).toBe(200);
    expect(suppliers.status).toBe(200);
    expect(warehouses.status).toBe(200);
    const body = purchaseOrderPageSchema.parse(response.body);
    const supplierIds = new Set(
      supplierChoicesSchema.parse(suppliers.body).items.map(({ id }) => id),
    );
    const warehouseIds = new Set(
      warehousePageSchema.parse(warehouses.body).items.map(({ id }) => id),
    );
    expect(body.items.map(({ id, status }) => ({ id, status }))).toEqual(
      Object.entries(orderIds).map(([status, id]) => ({ id, status })),
    );
    expect(body.nextCursor).toBeNull();
    for (const order of body.items) {
      expect(supplierIds.has(order.supplierId)).toBe(true);
      expect(warehouseIds.has(order.warehouseId)).toBe(true);
      expect(order.lineCount).toBeGreaterThan(0);
    }
    expect(settingsFixture(purchaseOrdersPath, 'GET')).toEqual(response);
  });

  it('filters orders by status, valid supplier and warehouse records, including combined filters', () => {
    const response = settingsFixture(purchaseOrdersPath, 'GET');
    const suppliers = settingsFixture('/api/inventory/suppliers', 'GET');
    const warehouses = settingsFixture('/api/inventory/warehouses', 'GET');
    assert(response, 'Expected purchase-order page fixture');
    assert(suppliers, 'Expected supplier catalog fixture');
    assert(warehouses, 'Expected warehouse catalog fixture');
    const all = purchaseOrderPageSchema.parse(response.body).items;
    const supplierIds = supplierChoicesSchema.parse(suppliers.body).items.map(({ id }) => id);
    const warehouseIds = warehousePageSchema.parse(warehouses.body).items.map(({ id }) => id);
    const filters: Record<string, string>[] = [
      ...Object.keys(orderIds).map((status) => ({ status })),
      ...supplierIds.map((supplierId) => ({ supplierId })),
      ...warehouseIds.map((warehouseId) => ({ warehouseId })),
      ...all.map(({ status, supplierId, warehouseId }) => ({ status, supplierId, warehouseId })),
    ];
    for (const filter of filters) {
      const path = `${purchaseOrdersPath}?${new URLSearchParams(filter)}`;
      const filtered = settingsFixture(path, 'GET');
      assert(filtered, `Expected filtered purchase orders for ${path}`);
      expect(filtered.status).toBe(200);
      const expected = all.filter((order) =>
        Object.entries(filter).every(([key, value]) => order[key as keyof typeof order] === value),
      );
      expect(purchaseOrderPageSchema.parse(filtered.body)).toEqual({
        items: expected,
        nextCursor: null,
      });
      expect(settingsFixture(path, 'GET')).toEqual(filtered);
    }
  });

  it('paginates orders with UUID cursors and preserves filters on subsequent pages', () => {
    const response = settingsFixture(purchaseOrdersPath, 'GET');
    assert(response, 'Expected purchase-order page fixture');
    const all = purchaseOrderPageSchema.parse(response.body).items;
    const firstOrder = all[0];
    assert(firstOrder, 'Expected an order for filtered pagination');
    const filters: Record<string, string>[] = [
      {},
      { supplierId: firstOrder.supplierId },
      { warehouseId: firstOrder.warehouseId },
      { status: 'partially_received' },
    ];
    for (const filter of filters) {
      const expected = all.filter((order) =>
        Object.entries(filter).every(([key, value]) => order[key as keyof typeof order] === value),
      );
      const collected: typeof all = [];
      let cursor: string | null = null;
      for (let index = 0; index < expected.length; index += 1) {
        const query = new URLSearchParams({ ...filter, limit: '1', ...(cursor ? { cursor } : {}) });
        const pageResponse = settingsFixture(`${purchaseOrdersPath}?${query}`, 'GET');
        assert(pageResponse, 'Expected purchase-order cursor page');
        expect(pageResponse.status).toBe(200);
        const page = purchaseOrderPageSchema.parse(pageResponse.body);
        expect(page.items).toEqual([expected[index]]);
        expect(page.nextCursor).toBe(index < expected.length - 1 ? expected[index]?.id : null);
        collected.push(...page.items);
        cursor = page.nextCursor;
      }
      expect(collected).toEqual(expected);
      const lastOrder = expected.at(-1);
      assert(lastOrder, 'Expected a final order on the filtered page');
      const query = new URLSearchParams({ ...filter, cursor: lastOrder.id, limit: '1' });
      expect(settingsFixture(`${purchaseOrdersPath}?${query}`, 'GET')).toEqual({
        status: 200,
        body: { items: [], nextCursor: null },
      });
    }
  });

  it.each(['draft', 'partially_received'] as const)(
    'returns the selected %s order with decimal-string line snapshots',
    (status) => {
      const path = `${purchaseOrdersPath}/${orderIds[status]}`;
      const response = settingsFixture(path, 'GET');
      const list = settingsFixture(purchaseOrdersPath, 'GET');
      const productResponse = settingsFixture(`/api/inventory/products/${productId}`, 'GET');
      assert(response, 'Expected selected purchase-order detail fixture');
      assert(list, 'Expected purchase-order page fixture');
      assert(productResponse, 'Expected existing product fixture');
      expect(response.status).toBe(200);
      expect(productResponse.status).toBe(200);
      const { lines, ...summary } = purchaseOrderSchema.parse(response.body);
      expect(summary).toEqual(
        purchaseOrderPageSchema.parse(list.body).items.find(({ id }) => id === orderIds[status]),
      );
      expect(summary.status).toBe(status);
      expect(lines).toHaveLength(summary.lineCount);
      const line = lines.find((item) => item.productId === productId);
      assert(line, 'Expected the existing serum product in the order');
      const product = productResponse.body as Dto['ProductDto'];
      expect(product).toMatchObject({ id: productId, baseUnit: 'ml' });
      expect(product.units).toContainEqual({
        id: '0199f000-0000-7000-8000-00000000c641',
        name: 'chai',
        factor: '100.000000',
      });
      expect(line.orderedUnit).toBe('chai');
      for (const item of lines) {
        expect(item.orderedUnitFactor).toMatch(/^\d+\.\d{6}$/);
        for (const quantity of [
          item.orderedEnteredQuantity,
          item.orderedQuantity,
          item.receivedQuantity,
        ]) {
          expect(quantity).toMatch(/^\d+\.\d{3}$/);
        }
        expect(Number(item.orderedEnteredQuantity)).toBeGreaterThan(0);
        expect(Number(item.orderedUnitFactor)).toBeGreaterThan(0);
        expect(Number(item.orderedQuantity)).toBe(
          Number(item.orderedEnteredQuantity) * Number(item.orderedUnitFactor),
        );
        if (status === 'draft') expect(item.receivedQuantity).toBe('0.000');
      }
      if (status === 'partially_received') {
        expect(Number(line.receivedQuantity)).toBeGreaterThan(0);
        expect(Number(line.orderedQuantity) - Number(line.receivedQuantity)).toBeGreaterThan(0);
      }
      expect(settingsFixture(path, 'GET')).toEqual(response);
    },
  );

  it.each([
    ['LOT-2026-01', { exists: true, expiryDate: '2027-06-30' }],
    ['LOT-NO-EXPIRY', { exists: true, expiryDate: null }],
    ['LOT-NEW', { exists: false, expiryDate: null }],
    ['lot-2026-01', { exists: false, expiryDate: null }],
    [' LOT-2026-01', { exists: false, expiryDate: null }],
    ['LOT-2026-01 ', { exists: false, expiryDate: null }],
    ['LOT-2026', { exists: false, expiryDate: null }],
  ] as const)('returns exact receipt-lot metadata for lot code %j', (lotCode, expected) => {
    const path = receiptLotPath(orderIds.partially_received, productId, lotCode);
    const response = settingsFixture(path, 'GET');
    assert(response, 'Expected purchase-order receipt-lot fixture');
    expect(response.status).toBe(200);
    const body: Dto['PurchaseOrderReceiptLotDto'] = purchaseOrderReceiptLotSchema.parse(
      response.body,
    );
    expect(body).toEqual(expected);
    expect(settingsFixture(path, 'GET')).toEqual(response);
  });

  it.each(['missing', '0199f000-0000-7000-8000-00000000ffff'])(
    'returns 404 for unknown order and receipt-lot order or product ids: %s',
    (missingId) => {
      for (const path of [
        `${purchaseOrdersPath}/${missingId}`,
        receiptLotPath(missingId, productId, 'LOT-2026-01'),
        receiptLotPath(orderIds.partially_received, missingId, 'LOT-2026-01'),
      ]) {
        expect(settingsFixture(path, 'GET')).toEqual({
          status: 404,
          body: { code: 'UI_SHOTS_NOT_FOUND' },
        });
      }
    },
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'keeps purchase orders and their supporting catalogs read-only after every %s request',
    (method) => {
      const readPaths = [
        '/api/inventory/suppliers',
        '/api/inventory/warehouses',
        '/api/inventory/settings',
        `/api/inventory/products/${productId}`,
        purchaseOrdersPath,
        ...[orderIds.draft, orderIds.partially_received].map((id) => `${purchaseOrdersPath}/${id}`),
        ...['LOT-2026-01', 'LOT-NO-EXPIRY', 'LOT-NEW'].map((lotCode) =>
          receiptLotPath(orderIds.partially_received, productId, lotCode),
        ),
      ];
      const before = structuredClone(
        readPaths.map((path) => {
          const response = settingsFixture(path, 'GET');
          assert(response, `Expected deterministic read fixture for ${path}`);
          expect(response.status).toBe(200);
          return response;
        }),
      );
      const suppliers = settingsFixture('/api/inventory/suppliers', 'GET');
      assert(suppliers, 'Expected supplier catalog fixture');
      const supplier = supplierChoicesSchema.parse(suppliers.body).items[0];
      assert(supplier, 'Expected a valid supplier record for blocked writes');
      for (const path of [
        purchaseOrdersPath,
        `${purchaseOrdersPath}/${orderIds.draft}`,
        `${purchaseOrdersPath}/${orderIds.partially_received}`,
        `${purchaseOrdersPath}/${orderIds.draft}/approve`,
        `${purchaseOrdersPath}/${orderIds.draft}/cancel`,
        `${purchaseOrdersPath}/${orderIds.partially_received}/close`,
        `${purchaseOrdersPath}/${orderIds.partially_received}/receipts`,
        receiptLotPath(orderIds.partially_received, productId, 'LOT-2026-01'),
        '/api/inventory/settings',
        '/api/inventory/suppliers',
        `/api/inventory/suppliers/${supplier.id}`,
        `/api/inventory/suppliers/${supplier.id}/archive`,
        `/api/inventory/suppliers/${supplier.id}/restore`,
        '/api/inventory/warehouses',
        `/api/inventory/warehouses/${centralWarehouse.id}`,
        `/api/inventory/warehouses/${centralWarehouse.id}/archive`,
        `/api/inventory/warehouses/${centralWarehouse.id}/default`,
        `/api/inventory/warehouses/${centralWarehouse.id}/restore`,
      ]) {
        expect(settingsFixture(path, method)).toEqual({
          status: 409,
          body: { code: 'UI_SHOTS_READ_ONLY' },
        });
        expect(readPaths.map((readPath) => settingsFixture(readPath, 'GET'))).toEqual(before);
      }
    },
  );

  it('contains no unmasked phone numbers in fixture responses', () => {
    const bodies = [
      '/api/tenant/booking',
      '/api/services?includeArchived=true',
      '/api/inventory/suppliers',
      '/api/inventory/warehouses',
      '/api/inventory/settings',
      purchaseOrdersPath,
      ...[orderIds.draft, orderIds.partially_received].map((id) => `${purchaseOrdersPath}/${id}`),
      ...['booking-settings', 'staff-skills', 'services', 'resources'].map((resource) =>
        branchPath(firstId, resource),
      ),
    ].map((path) => settingsFixture(path, 'GET')?.body);
    expect(JSON.stringify(bodies)).not.toMatch(/0[1-9]\d{8}|\+84/);
  });
});
