import { describe, expect, it } from 'vitest';
import { visibleInventoryTabs, visibleNavItems } from '../components/app/nav';
import type { Me } from '../lib/auth/use-me';
import {
  canManageAll,
  canViewInventory,
  manageCoversBranch,
  manageCoversCentral,
} from '../lib/inventory/access';

const permissions = (overrides: Partial<Me['permissions']>): Pick<Me, 'permissions'> => ({
  permissions: overrides as Me['permissions'],
});

const scope = (overrides: Partial<Me['permissions'][keyof Me['permissions']]>) => ({
  all: false,
  branchIds: [],
  assigned: false,
  own: false,
  ...overrides,
});

describe('inventory access display helpers', () => {
  it('allows viewing with view or manage in any non-empty scope', () => {
    expect(
      canViewInventory(permissions({ 'inventory.view': scope({ branchIds: ['branch-1'] }) })),
    ).toBe(true);
    expect(canViewInventory(permissions({ 'inventory.manage': scope({ all: true }) }))).toBe(true);
    expect(canViewInventory(permissions({ 'inventory.consume': scope({ all: true }) }))).toBe(
      false,
    );
    expect(canViewInventory(permissions({ 'inventory.view': scope({}) }))).toBe(false);
  });

  it('requires all scope for manage-all and central management', () => {
    expect(canManageAll(permissions({ 'inventory.manage': scope({ all: true }) }))).toBe(true);
    expect(
      canManageAll(permissions({ 'inventory.manage': scope({ branchIds: ['branch-1'] }) })),
    ).toBe(false);
    expect(manageCoversCentral(permissions({ 'inventory.manage': scope({ all: true }) }))).toBe(
      true,
    );
    expect(
      manageCoversCentral(permissions({ 'inventory.manage': scope({ branchIds: ['branch-1'] }) })),
    ).toBe(false);
  });

  it('covers only branches granted to manage unless scope is all', () => {
    const branchManager = permissions({
      'inventory.manage': scope({ branchIds: ['branch-1', 'branch-2'] }),
    });
    expect(manageCoversBranch(branchManager, 'branch-1')).toBe(true);
    expect(manageCoversBranch(branchManager, 'branch-3')).toBe(false);
    expect(
      manageCoversBranch(permissions({ 'inventory.manage': scope({ all: true }) }), 'branch-3'),
    ).toBe(true);
  });
});

describe('inventory configuration grant matrix', () => {
  it.each([
    ['all', { 'inventory.manage': scope({ all: true }) }, true, true, true],
    ['branch A', { 'inventory.manage': scope({ branchIds: ['branch-a'] }) }, false, true, false],
    ['branch B', { 'inventory.manage': scope({ branchIds: ['branch-b'] }) }, false, false, true],
    ['view', { 'inventory.view': scope({ all: true }) }, false, false, false],
    ['consume', { 'inventory.consume': scope({ all: true }) }, false, false, false],
    ['empty', {}, false, false, false],
    ['revoked', { 'inventory.manage': scope({}) }, false, false, false],
    [
      'mixed',
      {
        'inventory.view': scope({ all: true }),
        'inventory.manage': scope({ branchIds: ['branch-a'] }),
      },
      false,
      true,
      false,
    ],
  ] as const)(
    'derives settings and pair write affordances from current %s grants',
    (_label, grants, all, branchA, branchB) => {
      const me = permissions(grants);
      expect(canManageAll(me)).toBe(all);
      expect(manageCoversCentral(me)).toBe(all);
      expect(manageCoversBranch(me, 'branch-a')).toBe(branchA);
      expect(manageCoversBranch(me, 'branch-b')).toBe(branchB);
      expect(visibleInventoryTabs(me).some((tab) => tab.key === 'warehouses')).toBe(
        all || branchA || branchB,
      );
    },
  );

  it('preserves generic navigation feature gating and exposes only reader tabs after revocation', () => {
    const full = permissions({ 'inventory.manage': scope({ all: true }) });
    const revoked = permissions({ 'inventory.view': scope({ branchIds: ['branch-a'] }) });
    expect(visibleNavItems(full).some((item) => item.key === 'inventory')).toBe(false);
    expect(
      visibleNavItems(full, undefined, new Set(['inventory'])).find(
        (item) => item.key === 'inventory',
      )?.href,
    ).toBe('/kho');
    expect(visibleInventoryTabs(revoked).map((tab) => tab.key)).toEqual([
      'products',
      'stock',
      'documents',
      'alerts',
    ]);
    expect(canManageAll(revoked)).toBe(false);
    expect(manageCoversBranch(revoked, 'branch-a')).toBe(false);
    expect(
      visibleInventoryTabs(permissions({ 'inventory.consume': scope({ all: true }) })),
    ).toEqual([]);
  });
});

describe('alert and pending-issue affordances from current grants', () => {
  // Display rules composed only from the shared access helpers; the server stays authoritative.
  const lowStockLink = (me: Pick<Me, 'permissions'>, branchId: string | null) =>
    branchId === null ? manageCoversCentral(me) : manageCoversBranch(me, branchId);
  const pendingAction = (
    me: Pick<Me, 'permissions'>,
    warehouse: { branchId: string | null } | null,
  ) =>
    warehouse === null
      ? canManageAll(me)
      : warehouse.branchId === null
        ? manageCoversCentral(me)
        : manageCoversBranch(me, warehouse.branchId);
  const nullWarehouseRead = (me: Pick<Me, 'permissions'>) =>
    me.permissions['inventory.view']?.all === true || canManageAll(me);

  it.each([
    // label, grants, [branchA, branchB, central, null] action, null read, can view
    ['all', { 'inventory.manage': scope({ all: true }) }, [true, true, true, true], true, true],
    [
      'branch A',
      { 'inventory.manage': scope({ branchIds: ['branch-a'] }) },
      [true, false, false, false],
      false,
      true,
    ],
    [
      'branch B',
      { 'inventory.manage': scope({ branchIds: ['branch-b'] }) },
      [false, true, false, false],
      false,
      true,
    ],
    [
      'view all',
      { 'inventory.view': scope({ all: true }) },
      [false, false, false, false],
      true,
      true,
    ],
    [
      'view branch',
      { 'inventory.view': scope({ branchIds: ['branch-a'] }) },
      [false, false, false, false],
      false,
      true,
    ],
    [
      'mixed view all + manage branch',
      {
        'inventory.view': scope({ all: true }),
        'inventory.manage': scope({ branchIds: ['branch-a'] }),
      },
      [true, false, false, false],
      true,
      true,
    ],
    [
      'consume',
      { 'inventory.consume': scope({ all: true }) },
      [false, false, false, false],
      false,
      false,
    ],
    ['none', {}, [false, false, false, false], false, false],
    [
      'revoked manage',
      { 'inventory.view': scope({ branchIds: ['branch-a'] }), 'inventory.manage': scope({}) },
      [false, false, false, false],
      false,
      true,
    ],
    [
      'case-insensitive custom grant',
      { 'inventory.manage': scope({ branchIds: ['BRANCH-A'] }) },
      [true, false, false, false],
      false,
      true,
    ],
  ] as const)(
    'derives create-order links and pending actions for %s',
    (_label, grants, [branchA, branchB, central, none], nullRead, view) => {
      const me = permissions(grants);
      expect(canViewInventory(me)).toBe(view);
      expect(lowStockLink(me, 'branch-a')).toBe(branchA);
      expect(lowStockLink(me, 'branch-b')).toBe(branchB);
      expect(lowStockLink(me, null)).toBe(central);
      expect(pendingAction(me, { branchId: 'branch-a' })).toBe(branchA);
      expect(pendingAction(me, { branchId: 'branch-b' })).toBe(branchB);
      expect(pendingAction(me, { branchId: null })).toBe(central);
      expect(pendingAction(me, null)).toBe(none);
      expect(nullWarehouseRead(me)).toBe(nullRead);
    },
  );
});
