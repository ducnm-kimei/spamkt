// TEST-ONLY full-provisioning fixture (S1-16f): a tenant created through the real
// ProvisionTenantService (provision_tenant: tenant, domain, subscription, wrapped keys, system
// roles, first branch, invited owner, activation token, audit), unlike createTestTenant, which
// stays the bare-row fixture until the suites migrate (S1-16h). Tenants are never deleted.
import { randomBytes } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { plans, platformAdmins } from '../../src/db/schema/index.js';
import {
  ProvisionTenantService,
  type ProvisionedTenant,
} from '../../src/modules/platform/tenants/provision-tenant.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { ConfigKeyProvider } from '../../src/platform/crypto/key-provider.js';
import { withPlatform } from '../../src/platform/db/index.js';
import { freshSlug } from './tenant-fixture.js';

export const TEST_ROOT_DOMAIN = 'spa.localhost';

/** A service over the test config and master key (same as the API would build). */
export function testProvisionService(env: Record<string, string | undefined> = {}) {
  const config = loadApiConfig({
    NODE_ENV: 'test',
    DB_HOST: process.env.DB_HOST,
    DB_NAME: process.env.DB_NAME,
    DB_PASSWORD: process.env.DB_PASSWORD,
    ...env,
  });
  return { config, service: new ProvisionTenantService(new ConfigKeyProvider(config), config) };
}

/** An active platform admin (the audit actor); the row is never used to log in. */
export async function createTestPlatformAdmin(): Promise<string> {
  const id = uuidv7();
  await withPlatform((tx) =>
    tx.insert(platformAdmins).values({
      id,
      email: `prov-${id}@example.vn`,
      fullName: 'Quản trị',
      passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA',
      totpSecretEnc: randomBytes(52),
    }),
  );
  return id;
}

/** A fresh active plan (quotas given), so a test never depends on the seeded catalog. */
export async function createTestPlan(
  maxBranches = 3,
  maxUsers = 10,
  options: { listsFirst?: boolean; features?: string[]; code?: string } = {},
): Promise<string> {
  const id = uuidv7();
  // `listsFirst`: the newest plan sorts first by code, so a capped listing (100 rows, ordered by code)
  // still contains it however many test plans earlier runs left behind.
  // `code` overrides the generated code.
  const generated = options.listsFirst
    ? `a0_${(Number.MAX_SAFE_INTEGER - Date.now()).toString(16).padStart(14, '0')}${id.replaceAll('-', '').slice(-6)}`
    : `t_${id.replaceAll('-', '').slice(-20)}`;
  const code = options.code ?? generated;
  await withPlatform((tx) =>
    tx.insert(plans).values({
      id,
      code,
      name: 'Test',
      maxBranches,
      maxUsers,
      ...(options.features === undefined ? {} : { features: options.features }),
    }),
  );
  return id;
}

export interface CreateProvisionedTenantOptions {
  slug?: string;
  name?: string;
  planId?: string;
  adminId?: string;
  /** The invited owner's email (default: a fresh example.vn address). */
  ownerEmail?: string;
  /** TENANT_ROOT_DOMAIN of the API that will serve the tenant (default: the test config's). */
  rootDomain?: string;
}

/** Provisions a new tenant with an invited owner; returns the service result plus the ids used. */
export async function createProvisionedTenant(
  options: CreateProvisionedTenantOptions = {},
): Promise<ProvisionedTenant & { adminId: string; planId: string; ownerEmail: string }> {
  const adminId = options.adminId ?? (await createTestPlatformAdmin());
  const planId = options.planId ?? (await createTestPlan());
  const { service } = testProvisionService(
    options.rootDomain === undefined ? {} : { TENANT_ROOT_DOMAIN: options.rootDomain },
  );
  const ownerEmail = options.ownerEmail ?? `owner-${uuidv7()}@example.vn`;
  const result = await service.provision({
    request: {
      slug: options.slug ?? freshSlug(),
      name: options.name ?? 'Spa test',
      planId,
      firstBranchName: 'Cơ sở 1',
      owner: { fullName: 'Chủ spa', email: ownerEmail },
    },
    adminId,
    ip: null,
    requestId: uuidv7(),
  });
  return { ...result, adminId, planId, ownerEmail };
}

/** Same as createProvisionedTenant but returns only the tenant id (drop-in for createTestTenant). */
export async function createProvisionedTenantId(name?: string): Promise<string> {
  return (await createProvisionedTenant(name === undefined ? {} : { name })).tenantId;
}
