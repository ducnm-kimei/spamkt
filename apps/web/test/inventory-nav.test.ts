import { describe, expect, it } from 'vitest';
import * as nav from '../components/app/nav';
import {
  INVENTORY_TABS,
  isNavCurrent,
  NAV_ITEMS,
  visibleInventoryTabs,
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

  it('registers all inventory tabs in workflow order', () => {
    expect(INVENTORY_TABS.map(({ key, href }) => [key, href])).toEqual([
      ['products', '/kho/san-pham'],
      ['norms', '/kho/dinh-muc'],
      ['stock', '/kho/ton'],
      ['documents', '/kho/phieu'],
      ['purchaseOrders', '/kho/don-dat-hang'],
      ['suppliers', '/kho/nha-cung-cap'],
      ['alerts', '/kho/canh-bao'],
      ['warehouses', '/kho/cai-dat'],
    ]);
  });

  const reader = ['products', 'stock', 'documents', 'alerts'];
  const manager = [
    'products',
    'norms',
    'stock',
    'documents',
    'purchaseOrders',
    'suppliers',
    'alerts',
    'warehouses',
  ];
  const branch = { ...scope(), branchIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'] };
  const cases: [string, Me['permissions'], string[]][] = [
    ['none', {}, []],
    ['consume only', { 'inventory.consume': scope(true) }, []],
    ['reader', { 'inventory.view': scope(true) }, reader],
    ['manage all', { 'inventory.manage': scope(true) }, manager],
    ['branch manager', { 'inventory.manage': branch }, manager],
    ['own only', { 'inventory.manage': { ...scope(), own: true } }, []],
    ['assigned only', { 'inventory.manage': { ...scope(), assigned: true } }, []],
    [
      'mixed reader',
      { 'inventory.view': branch, 'inventory.manage': { ...scope(), assigned: true } },
      reader,
    ],
    [
      'mixed manager',
      { 'inventory.consume': scope(true), 'inventory.view': branch, 'inventory.manage': branch },
      manager,
    ],
    ['revoked', { 'inventory.manage': scope(), 'inventory.view': scope() }, []],
  ];
  it.each(cases)('shows tabs from the current grants: %s', (_, permissions, expected) => {
    const snapshot = { permissions, roleName: 'Custom' };
    const keys = visibleInventoryTabs(snapshot).map((tab) => tab.key);
    expect(keys).toEqual(expected);
  });

  it('retains the generic permission filter for settings tabs', () => {
    expect(visibleTabs(nav.SETTINGS_TABS, me({})).map((tab) => tab.key)).toEqual([
      'notifications',
      'appearance',
      'install',
    ]);
  });
});
