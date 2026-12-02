// S8-02b: plan feature flag that unlocks the inventory module for a tenant (Q-74).
export const PLAN_FEATURE_INVENTORY = 'inventory';

export function planHasInventory(features: readonly string[]): boolean {
  return features.includes(PLAN_FEATURE_INVENTORY);
}
