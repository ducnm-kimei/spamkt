// @vitest-environment node
import { assert, describe, expect, it } from 'vitest';
import { normSetSchema } from '@spamkt/shared';
import type { components } from '../lib/api/schema';
import { appointmentsFixture } from './ui-shots-appointments-fixtures.mjs';
import { SETTINGS_FIXTURE_PATTERNS, settingsFixture } from './ui-shots-settings-fixtures.mjs';

type Dto = components['schemas'];
const firstId = '0199f000-0000-7000-8000-00000000c501';
const branchPath = (branchId: string, resource: string) => `/api/branches/${branchId}/${resource}`;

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
      body: { items: [], nextCursor: null },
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

  it('contains no unmasked phone numbers in fixture responses', () => {
    const bodies = [
      '/api/tenant/booking',
      '/api/services?includeArchived=true',
      ...['booking-settings', 'staff-skills', 'services', 'resources'].map((resource) =>
        branchPath(firstId, resource),
      ),
    ].map((path) => settingsFixture(path, 'GET')?.body);
    expect(JSON.stringify(bodies)).not.toMatch(/0[1-9]\d{8}|\+84/);
  });
});
