import { describe, expect, it } from 'vitest';
import {
  INVENTORY_TABS,
  isNavCurrent,
  NAV_ITEMS,
  visibleNavItems,
  visibleTabs,
} from '../components/app/nav';
import type { Me } from '../lib/auth/use-me';

const scope = (all = false) => ({ all, branchIds: [], assigned: false, own: false });
const me = (permissions: Me['permissions']) => ({ permissions });
const inventoryItem = NAV_ITEMS.find((item) => item.key === 'inventory')!;

describe('inventory navigation', () => {
  it('hides inventory when the user has no inventory view or manage permission', () => {
    expect(visibleNavItems(me({}), NAV_ITEMS, new Set(['inventory']))).not.toContain(inventoryItem);
  });

  it('hides inventory for consume-only users', () => {
    expect(
      visibleNavItems(me({ 'inventory.consume': scope(true) }), NAV_ITEMS, new Set(['inventory'])),
    ).not.toContain(inventoryItem);
  });

  it.each([
    {
      all: false,
      branchIds: ['0190b2c0-0000-7000-8000-000000000002'],
      assigned: false,
      own: false,
    },
    { all: false, branchIds: [], assigned: true, own: false },
  ])('keeps the inventory menu hidden for scoped consume-only users (S8-17b2)', (consume) => {
    expect(
      visibleNavItems(me({ 'inventory.consume': consume }), NAV_ITEMS, new Set(['inventory'])),
    ).not.toContain(inventoryItem);
  });

  it('hides inventory while the plan feature is unavailable', () => {
    expect(visibleNavItems(me({ 'inventory.view': scope(true) }), NAV_ITEMS)).not.toContain(
      inventoryItem,
    );
  });

  it.each(['inventory.view', 'inventory.manage'] as const)(
    'shows inventory with %s and the plan feature',
    (permission) => {
      expect(
        visibleNavItems(me({ [permission]: scope(true) }), NAV_ITEMS, new Set(['inventory'])),
      ).toContainEqual(inventoryItem);
    },
  );

  it('places inventory immediately after campaign and marks nested product routes current', () => {
    const keys = NAV_ITEMS.map((item) => item.key);
    expect(keys.indexOf('inventory')).toBe(keys.indexOf('campaign') + 1);
    expect(inventoryItem.href).toBe('/kho');
    expect(isNavCurrent(inventoryItem, '/kho/san-pham')).toBe(true);
  });

  it('offers products, suppliers and warehouse settings to inventory readers in that order', () => {
    const me = { 'inventory.view': scope(true) };
    expect(INVENTORY_TABS.map(({ key, href }) => [key, href])).toEqual([
      ['products', '/kho/san-pham'],
      ['stock', '/kho/ton'],
      ['documents', '/kho/phieu'],
      ['suppliers', '/kho/nha-cung-cap'],
      ['warehouses', '/kho/cai-dat'],
    ]);
    expect(visibleTabs(INVENTORY_TABS, { permissions: me }).map((tab) => tab.key)).toEqual([
      'products',
      'stock',
      'documents',
      'suppliers',
      'warehouses',
    ]);
  });
});
