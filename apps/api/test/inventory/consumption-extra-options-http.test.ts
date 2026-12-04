// S8-17b: opt-in appointment material search is scoped, paginated, and quantity-free.
import { consumptionOptionsSchema } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeOf, json } from '../support/session-http.js';
import { type ConsumptionActor, consumptionWorld } from './consumption.fixture.js';

let world: Awaited<ReturnType<typeof consumptionWorld>>;
const pathOf = (id: string) => `/inventory/appointments/${id}/consumption-options`;
const extraPath = (id: string, query: URLSearchParams) => `${pathOf(id)}?${query.toString()}`;
const queryOf = (values: Record<string, string> = {}) =>
  new URLSearchParams({ includeExtra: 'true', ...values });
const getExtra = (
  actor: ConsumptionActor,
  appointmentId: string,
  values: Record<string, string> = {},
) => world.get(actor, extraPath(appointmentId, queryOf(values)));
const idsOf = (items: readonly { productId: string }[]) => items.map(({ productId }) => productId);
type ExtraMaterialPage = {
  items: { productId: string; code: string; name: string; baseUnit: string }[];
  nextCursor: string | null;
};
type OptionsPayload = ReturnType<typeof consumptionOptionsSchema.parse> & {
  extraMaterials: ExtraMaterialPage;
};
const expectPrivate = (text: string) => {
  expect(text).not.toContain(world.customerCanary);
  expect(text).not.toContain(world.c1);
  expect(text).not.toContain('customerId');
  expect(text).not.toMatch(/\b0\d{9}\b/);
  expect(text).not.toContain('+84901234567');
};
const readOptions = (text: string) => {
  const raw = json(text);
  const parsed = consumptionOptionsSchema.parse(raw);
  expect(parsed).toEqual(raw);
  return raw as unknown as OptionsPayload;
};
async function createProduct(
  actor: 'owner' | 'ownerB',
  product: { code: string; name: string; kind?: 'consumable' | 'retail' },
) {
  const reply = await world.post(actor, '/inventory/products', {
    code: product.code,
    name: product.name,
    kind: product.kind ?? 'consumable',
    baseUnit: 'ea',
  });
  expect(reply.status, reply.text).toBe(201);
  return json(reply.text) as { id: string; code: string; name: string; baseUnit: string };
}

beforeAll(async () => {
  world = await consumptionWorld();
}, 60_000);
afterAll(async () => {
  await world?.close();
});

describe('extra appointment consumption options', () => {
  it('keeps the plain response and false opt-in shape unchanged, then returns a safe searched page', async () => {
    const foreignWarehouse = await world.post('ownerB', '/inventory/warehouses', {
      name: 'Foreign consumption warehouse',
      branchId: null,
    });
    expect(foreignWarehouse.status, foreignWarehouse.text).toBe(201);

    const plain = await world.get('owner', pathOf(world.apptA1));
    const disabled = await world.get('owner', `${pathOf(world.apptA1)}?includeExtra=false`);
    expect(plain.status, plain.text).toBe(200);
    expect(disabled.status, disabled.text).toBe(200);
    expect(json(disabled.text)).toEqual(json(plain.text));
    expect(json(disabled.text)).not.toHaveProperty('extraMaterials');

    const unfiltered = await getExtra('owner', world.apptA1);
    expect(unfiltered.status, unfiltered.text).toBe(200);
    expect(idsOf(readOptions(unfiltered.text).extraMaterials.items)).toEqual(
      expect.arrayContaining([world.p1, world.p2, world.p3]),
    );

    const reply = await getExtra('owner', world.apptA1, { q: 'Consumption P3' });
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expectPrivate(reply.text);
    const options = readOptions(reply.text);
    expect(options.extraMaterials).toEqual({
      items: [{ productId: world.p3, code: 'P3', name: 'Consumption P3', baseUnit: 'ea' }],
      nextCursor: null,
    });
    expect(new Set(idsOf(options.lots))).toEqual(new Set([world.p1, world.p3]));
    expect(
      options.lots.every((lot: { warehouseId: string }) => lot.warehouseId === world.whA),
    ).toBe(true);
    for (const lot of options.lots)
      expect(Object.keys(lot).sort()).toEqual([
        'expiryDate',
        'lotCode',
        'productId',
        'warehouseId',
      ]);
    for (const item of options.extraMaterials.items)
      expect(Object.keys(item).sort()).toEqual(['baseUnit', 'code', 'name', 'productId']);
    expect(options.warehouses.map((warehouse: { id: string }) => warehouse.id)).toEqual([
      world.whA,
    ]);
    expect(JSON.stringify(options.extraMaterials)).not.toMatch(/quantity|balance|price|cost/i);
  });

  it.each([
    ['mgrA', 'branch', 'apptA1'],
    ['tech2', 'all', 'apptB'],
  ] as const)(
    'allows %s with %s consume scope to search a covered appointment',
    async (actor, scope, key) => {
      await world.setPermissions(
        actor,
        [{ permission: 'inventory.consume', scope }],
        [world.branchA],
      );
      const reply = await getExtra(actor, world[key], { q: 'Consumption P3' });
      expect(reply.status, reply.text).toBe(200);
      expect(idsOf(readOptions(reply.text).extraMaterials.items)).toEqual([world.p3]);
    },
  );

  it('denies an assigned-only consume grant from searching extra materials', async () => {
    await world.setPermissions(
      'tech',
      [{ permission: 'inventory.consume', scope: 'assigned' }],
      [world.branchA],
    );
    const reply = await getExtra('tech', world.apptA1, { q: 'Consumption P3' });
    expect(codeOf(reply), reply.text).toBe('403 PERMISSION_DENIED');
  });

  it('requires all or appointment-branch consume coverage and ignores unrelated branch and reader grants', async () => {
    await world.setPermissions(
      'tech2',
      [{ permission: 'inventory.consume', scope: 'assigned' }],
      [world.branchA],
    );
    await world.setPermissions(
      'tech2',
      [
        { permission: 'inventory.consume', scope: 'branch' },
        { permission: 'inventory.view', scope: 'branch' },
      ],
      [world.branchB],
      { retainExisting: true },
    );

    const assigned = await getExtra('tech2', world.apptA2, { q: 'Consumption P3' });
    expect(codeOf(assigned), assigned.text).toBe('403 PERMISSION_DENIED');
    const outside = await getExtra('tech2', world.apptA1, { q: 'Consumption P3' });
    expect(codeOf(outside), outside.text).toBe('404 NOT_FOUND');
  });

  it.each([
    ['doctor', 'apptA1', '403 PERMISSION_DENIED'],
    ['mgrA', 'apptB', '404 NOT_FOUND'],
    ['mgrB', 'apptA1', '404 NOT_FOUND'],
    ['ownerB', 'apptA1', '404 NOT_FOUND'],
    ['owner', 'apptConfirmed', '409 APPOINTMENT_NOT_IN_SERVICE'],
    ['ownerC', 'apptA1', '403 INVENTORY_DISABLED'],
  ] as const)('enforces %s on %s search as %s', async (actor, key, expected) => {
    const reply = await getExtra(actor, world[key], { q: 'Consumption' });
    expect(codeOf(reply), reply.text).toBe(expected);
    expectPrivate(reply.text);
  });

  it('treats malformed appointment ids as missing during extra search', async () => {
    const reply = await getExtra('owner', 'not-a-uuid', { q: 'Consumption' });
    expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
  });

  it('normalizes an uppercase appointment UUID before checking branch coverage', async () => {
    await world.setPermissions(
      'mgrA',
      [{ permission: 'inventory.consume', scope: 'branch' }],
      [world.branchA],
    );
    const reply = await getExtra('mgrA', world.apptA1.toUpperCase(), { q: 'Consumption P3' });
    expect(reply.status, reply.text).toBe(200);
    expect(readOptions(reply.text).appointmentId).toBe(world.apptA1);
  });

  it('rechecks a revoked permission and a downgraded plan on the next search', async () => {
    const role = await world.setPermissions(
      'mgrA',
      [{ permission: 'inventory.consume', scope: 'branch' }],
      [world.branchA],
    );
    const warm = await getExtra('mgrA', world.apptA1, { q: 'Consumption P3' });
    expect(warm.status, warm.text).toBe(200);
    await role.revoke('inventory.consume', { invalidateCache: false });
    const revoked = await getExtra('mgrA', world.apptA1, { q: 'Consumption P3' });
    expect(codeOf(revoked), revoked.text).toBe('403 PERMISSION_DENIED');

    await world.setInventoryEnabled(false);
    try {
      const downgraded = await getExtra('owner', world.apptA1, { q: 'Consumption P3' });
      expect(codeOf(downgraded), downgraded.text).toBe('403 INVENTORY_DISABLED');
    } finally {
      await world.setInventoryEnabled(true);
    }
  });

  it('rejects search fields unless extra materials are explicitly enabled and validates bounds', async () => {
    for (const query of [
      '?q=serum',
      '?cursor=opaque',
      '?limit=20',
      '?includeExtra=false&q=serum',
      '?includeExtra=maybe',
      `?includeExtra=true&q=${'x'.repeat(201)}`,
      '?includeExtra=true&cursor=not-a-cursor',
      '?includeExtra=true&limit=0',
      '?includeExtra=true&limit=51',
      '?includeExtra=true&limit=abc',
      '?includeExtra=true&limit=1.5',
      '?includeExtra=true&limit=1e1',
    ]) {
      const reply = await world.get('owner', `${pathOf(world.apptA1)}${query}`);
      expect(codeOf(reply), `${query}: ${reply.text}`).toBe('400 BAD_REQUEST');
    }
  });

  it('returns default and bounded cursor pages with case-insensitive name and code search', async () => {
    const marker = `page-${uuidv7().slice(-8)}`;
    const products: Awaited<ReturnType<typeof createProduct>>[] = [];
    for (let index = 0; index < 23; index++) {
      const suffix = String(index).padStart(2, '0');
      products.push(
        await createProduct('owner', {
          code: `PG-${marker}-${suffix}`,
          name: `Material ${marker} ${suffix}`,
        }),
      );
    }
    const orderedIds = products.map((product) => product.id);
    const first = await world.get(
      'owner',
      extraPath(world.apptA1, queryOf({ q: marker.toUpperCase() })),
    );
    expect(first.status, first.text).toBe(200);
    const firstPage = readOptions(first.text).extraMaterials;
    expect(firstPage.items).toHaveLength(20);
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    expect(idsOf(firstPage.items)).toEqual(orderedIds.slice(0, 20));

    const last = await world.get(
      'owner',
      extraPath(
        world.apptA1,
        queryOf({ q: marker, cursor: firstPage.nextCursor as string, limit: '50' }),
      ),
    );
    expect(last.status, last.text).toBe(200);
    const lastPage = readOptions(last.text).extraMaterials;
    expect(lastPage.items).toHaveLength(3);
    expect(lastPage.nextCursor).toBeNull();
    expect(idsOf(lastPage.items)).toEqual(orderedIds.slice(20));

    const codeSearch = await world.get(
      'owner',
      extraPath(world.apptA1, queryOf({ q: products[5]!.code.toLowerCase(), limit: '50' })),
    );
    expect(codeSearch.status, codeSearch.text).toBe(200);
    expect(idsOf(readOptions(codeSearch.text).extraMaterials.items)).toEqual([products[5]!.id]);
  });

  it('treats SQL wildcard characters literally and excludes retail, archived, and foreign products', async () => {
    const marker = `literal-${uuidv7().slice(-8)}`;
    const match = await createProduct('owner', {
      code: `LIT-${marker}%_\\`,
      name: `Extra ${marker}%_\\`,
    });
    await createProduct('owner', {
      code: `DECOY-${uuidv7().slice(-8)}`,
      name: `Extra ${marker}AX\\`,
    });
    await createProduct('owner', {
      code: `RET-${uuidv7().slice(-8)}`,
      name: `Extra ${marker}%_\\`,
      kind: 'retail',
    });
    const archived = await createProduct('owner', {
      code: `ARC-${uuidv7().slice(-8)}`,
      name: `Extra ${marker}%_\\`,
    });
    const archiveReply = await world.post('owner', `/inventory/products/${archived.id}/archive`);
    expect(archiveReply.status, archiveReply.text).toBe(200);
    await createProduct('ownerB', {
      code: `FOR-${uuidv7().slice(-8)}`,
      name: `Extra ${marker}%_\\`,
    });

    const reply = await world.get(
      'owner',
      extraPath(world.apptA1, queryOf({ q: `${marker}%_\\`, limit: '50' })),
    );
    expect(reply.status, reply.text).toBe(200);
    expect(idsOf(readOptions(reply.text).extraMaterials.items)).toEqual([match.id]);
  });

  it('returns empty norms and an empty search page without changing the appointment', async () => {
    const clear = await world.call('owner', 'PUT', `/inventory/services/${world.service}/norms`, {
      expectedVersion: 1,
      lines: [],
    });
    expect(clear.status, clear.text).toBe(200);
    const before = await world.snapshot(world.apptA1);
    try {
      const reply = await world.get(
        'owner',
        extraPath(world.apptA1, queryOf({ q: `no-match-${uuidv7()}` })),
      );
      expect(reply.status, reply.text).toBe(200);
      const options = readOptions(reply.text);
      expect(options.norm).toEqual([]);
      expect(options.lots).toEqual([]);
      expect(options.extraMaterials).toEqual({ items: [], nextCursor: null });
      expect(await world.snapshot(world.apptA1)).toEqual(before);
    } finally {
      const restore = await world.call(
        'owner',
        'PUT',
        `/inventory/services/${world.service}/norms`,
        {
          expectedVersion: 2,
          lines: [
            { productId: world.p1, quantity: '10' },
            { productId: world.p2, quantity: '1' },
          ],
        },
      );
      expect(restore.status, restore.text).toBe(200);
    }
  });
});
