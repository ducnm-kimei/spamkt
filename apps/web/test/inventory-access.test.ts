import { describe, expect, it } from 'vitest';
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
