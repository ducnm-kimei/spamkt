import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requireInventoryEnabled } from '../../src/modules/inventory/inventory-scope.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { createBareTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';

let inventoryTenant: string;
let campaignTenant: string;
let emptyPlanTenant: string;
let noSubscriptionTenant: string;

async function expectInventoryDisabled(tenantId: string): Promise<void> {
  const error = await withTenant(tenantId, (tx) => requireInventoryEnabled(tx)).then(
    () => undefined,
    (rejection: unknown) => rejection,
  );
  expect(error).toBeInstanceOf(AppException);
  if (!(error instanceof AppException)) throw new Error('Expected INVENTORY_DISABLED');
  expect(error.getStatus()).toBe(403);
  expect(error.code).toBe('INVENTORY_DISABLED');
}

beforeAll(async () => {
  const [inventoryPlanId, campaignPlanId, emptyPlanId] = await Promise.all([
    createTestPlan(3, 10, { features: ['inventory'] }),
    createTestPlan(3, 10, { features: ['campaign'] }),
    createTestPlan(3, 10, { features: [] }),
  ]);
  [inventoryTenant, campaignTenant, emptyPlanTenant, noSubscriptionTenant] = await Promise.all([
    createBareTenant(),
    createBareTenant(),
    createBareTenant(),
    createBareTenant(),
  ]);
  await Promise.all([
    insertSubscription(inventoryTenant, { planId: inventoryPlanId, branchQuota: 3, userQuota: 10 }),
    insertSubscription(campaignTenant, { planId: campaignPlanId, branchQuota: 3, userQuota: 10 }),
    insertSubscription(emptyPlanTenant, { planId: emptyPlanId, branchQuota: 3, userQuota: 10 }),
  ]);
});

afterAll(async () => {
  await closeDatabase();
});

describe('requireInventoryEnabled', () => {
  it('resolves for a tenant whose plan includes inventory', async () => {
    await expect(
      withTenant(inventoryTenant, (tx) => requireInventoryEnabled(tx)),
    ).resolves.toBeUndefined();
  });

  it('rejects a tenant whose plan only includes campaign', async () => {
    await expectInventoryDisabled(campaignTenant);
  });

  it('rejects a tenant whose plan has no features', async () => {
    await expectInventoryDisabled(emptyPlanTenant);
  });

  it('rejects a tenant without a subscription row', async () => {
    await expectInventoryDisabled(noSubscriptionTenant);
  });

  it('uses each tenant subscription independently', async () => {
    await expect(
      withTenant(inventoryTenant, (tx) => requireInventoryEnabled(tx)),
    ).resolves.toBeUndefined();
    await expectInventoryDisabled(campaignTenant);
  });
});
