import { describe, expect, it } from 'vitest';
import {
  PLAN_FEATURE_CUSTOMER_APP,
  PLAN_FEATURE_CUSTOMER_APP_PHASE2,
  planHasCustomerApp,
  planHasCustomerAppPhase2,
  planHasInventory,
} from './index.ts';

describe('customer app plan features', () => {
  it('uses the exact plan feature keys', () => {
    expect(PLAN_FEATURE_CUSTOMER_APP).toBe('customer_app');
    expect(PLAN_FEATURE_CUSTOMER_APP_PHASE2).toBe('customer_app_phase2');
  });

  it.each([
    { features: [], expected: false },
    { features: ['campaign', 'inventory'], expected: false },
    { features: ['customer_app'], expected: true },
    { features: ['customer_app_phase2'], expected: false },
    { features: ['Customer_app'], expected: false },
    { features: ['customer_app '], expected: false },
    { features: ['customer_app', 'customer_app'], expected: true },
  ])('planHasCustomerApp($features) is $expected', ({ features, expected }) => {
    expect(planHasCustomerApp(features)).toBe(expected);
  });

  it.each([
    { features: [], expected: false },
    { features: ['campaign', 'inventory'], expected: false },
    { features: ['customer_app_phase2'], expected: false },
    { features: ['customer_app'], expected: false },
    { features: ['customer_app', 'customer_app_phase2'], expected: true },
    { features: ['customer_app_phase2', 'customer_app'], expected: true },
    { features: ['customer_app', 'customer_app', 'customer_app_phase2'], expected: true },
    { features: ['Customer_app', 'customer_app_phase2'], expected: false },
    { features: ['customer_app ', 'customer_app_phase2'], expected: false },
    { features: ['customer_app', 'Customer_app_phase2'], expected: false },
    { features: ['customer_app', 'customer_app_phase2 '], expected: false },
  ])('planHasCustomerAppPhase2($features) is $expected', ({ features, expected }) => {
    expect(planHasCustomerAppPhase2(features)).toBe(expected);
  });

  it('does not treat the customer app as inventory', () => {
    expect(planHasInventory(['customer_app'])).toBe(false);
  });
});
