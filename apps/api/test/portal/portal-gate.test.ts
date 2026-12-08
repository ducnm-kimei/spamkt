import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { users } from '../../src/db/schema/index.js';
import {
  portalState,
  requirePortalAvailable,
  requirePortalPlan,
} from '../../src/modules/portal/portal-gate.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { insertSubscription, setTenantStatus } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

async function fixture(features: string[] | null, enabled?: boolean) {
  const tenantId = await createTestTenant();
  if (features !== null)
    await insertSubscription(tenantId, {
      planId: await createTestPlan(3, 10, { features }),
      branchQuota: 3,
      userQuota: 10,
    });
  if (enabled !== undefined)
    await withTenant(tenantId, async (tx) => {
      const userId = uuidv7();
      await tx
        .insert(users)
        .values({ id: userId, tenantId, fullName: 'Owner', email: `${userId}@example.test` });
      await tx.execute(sql`INSERT INTO portal_settings (tenant_id, display_name, enabled, updated_by)
      VALUES (${tenantId}, 'Spa', ${enabled}, ${userId})`);
    });
  return tenantId;
}

describe('portal availability', () => {
  it.each([
    [['customer_app'], true, 'available'],
    [['customer_app'], undefined, 'disabled'],
    [['customer_app'], false, 'disabled'],
    [[], true, 'plan_missing'],
    [null, undefined, 'plan_missing'],
  ] as const)('uses features %j and settings %s → %s', async (features, enabled, expected) => {
    const tenant = await fixture(features === null ? null : [...features], enabled);
    expect(await withTenant(tenant, portalState)).toBe(expected);
  });
  it.each([{ features: ['customer_app'] }, { features: [] }])(
    'prioritizes suspension over plan and settings ($features)',
    async ({ features }) => {
      const tenant = await fixture(features, true);
      await setTenantStatus(tenant, 'suspended');
      expect(await withTenant(tenant, portalState)).toBe('suspended');
    },
  );
  it('reads settings again after each committed toggle', async () => {
    const tenant = await fixture(['customer_app'], true);
    for (const enabled of [false, true]) {
      await withTenant(tenant, (tx) =>
        tx.execute(sql`UPDATE portal_settings SET enabled = ${enabled}`),
      );
      expect(await withTenant(tenant, portalState)).toBe(enabled ? 'available' : 'disabled');
    }
  });
  it('gates staff on the plan alone and conceals unavailable public portals', async () => {
    const missing = await fixture([], true);
    const disabled = await fixture(['customer_app'], false);
    await expect(withTenant(disabled, requirePortalPlan)).resolves.toBeUndefined();
    for (const [tenant, gate, status, code] of [
      [missing, requirePortalPlan, 403, 'PORTAL_DISABLED'],
      [missing, requirePortalAvailable, 404, 'PORTAL_UNAVAILABLE'],
      [disabled, requirePortalAvailable, 404, 'PORTAL_UNAVAILABLE'],
    ] as const) {
      const error: unknown = await withTenant(tenant, gate).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AppException);
      if (!(error instanceof AppException)) throw new Error('Expected portal gate error');
      expect(error.getStatus()).toBe(status);
      expect(error.code).toBe(code);
    }
    await expect(
      withTenant(await fixture(['customer_app'], true), requirePortalAvailable),
    ).resolves.toBeUndefined();
  });
});
