// S10-02b: plan feature flags of the customer app (erd.md §18 decision 78, ADR 0002).
export const PLAN_FEATURE_CUSTOMER_APP = 'customer_app';
export const PLAN_FEATURE_CUSTOMER_APP_PHASE2 = 'customer_app_phase2';

export function planHasCustomerApp(features: readonly string[]): boolean {
  return features.includes(PLAN_FEATURE_CUSTOMER_APP);
}

export function planHasCustomerAppPhase2(features: readonly string[]): boolean {
  return planHasCustomerApp(features) && features.includes(PLAN_FEATURE_CUSTOMER_APP_PHASE2);
}
