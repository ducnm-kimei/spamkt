import { describe, expect, it } from 'vitest';
import { planHasCampaign } from './index.ts';
import { PLAN_FEATURE_INVENTORY, planHasInventory } from './inventory-plan.ts';

describe('planHasInventory', () => {
  it("uses 'inventory' as the plan feature key", () => {
    expect(PLAN_FEATURE_INVENTORY).toBe('inventory');
  });
  it('is false for an empty feature list', () => {
    expect(planHasInventory([])).toBe(false);
  });
  it('is false when only campaign is present', () => {
    expect(planHasInventory(['campaign'])).toBe(false);
  });
  it('is true when inventory is present', () => {
    expect(planHasInventory(['inventory'])).toBe(true);
  });
  it('is true when inventory is present alongside another feature', () => {
    expect(planHasInventory(['campaign', 'inventory'])).toBe(true);
  });
  it.each([['Inventory'], ['inventory '], ['inventory.manage']])(
    'requires an exact feature match for %s',
    (feature) => {
      expect(planHasInventory([feature])).toBe(false);
    },
  );
  it('does not treat inventory as the campaign feature', () => {
    expect(planHasCampaign(['inventory'])).toBe(false);
  });
});
