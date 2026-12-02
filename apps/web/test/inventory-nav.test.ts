import { describe, expect, it } from 'vitest';
import { isNavCurrent, NAV_ITEMS, visibleNavItems } from '../components/app/nav';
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
});
