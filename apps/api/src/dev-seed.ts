// DEVELOPMENT ONLY: the demo fixture of `make seed` (S0-09c; CLAUDE.md invariants 1, 7, 8). Only
// src/seed.ts imports this module (outside platform/db, which does not export it), after its
// NODE_ENV / SEED_ALLOW / DB_NAME guard; it then checks databaseEnvironment() before any write.
// Not in the runtime image (tsconfig.build.json excludes it).
//
// `make seed` has two steps (owner decision 1(a) on #108):
//   1. createSeedTenant (here), in recoverable stages (S1-03f, S1-16g):
//      a. a tenant absent by id and slug is created ATOMICALLY by ProvisionTenantService
//         (provision_tenant: tenant, domain, subscription, keys, roles, first branch, invited
//         owner, audit) with a real active platform admin as actor (`make platform-admin`; the
//         seed creates none and fails with SEED_ADMIN_MISSING). The owner's one-time activation
//         link goes to the operator's console only (seed.ts), printed as soon as provisioning commits. An existing tenant is only verified;
//      b. as spa_app in ONE withTenant transaction: the tenant row is validated, then the five
//         system roles (seedSystemRoles, S1-05e: inserted once, verified on reruns), branches +
//         CryptoService.initialize (owner decision 5a on #43) commit or roll back together.
//      A bare tenant row of an older seed (no owner) is SEED_TENANT_INCOMPLETE, one without a
//      subscription SEED_SUBSCRIPTION_MISSING (spa_platform cannot create it since 0029): reset the dev DB.
//      Existing fixture rows are validated,
//      never renamed or overwritten; keys are never rotated.
//      c. the fixture's plan (DEV_FULL_PLAN for the demo) when its code is absent, then the tenant's subscription must exist
//         (made by provision_tenant; spa_platform cannot create one since 0029); then, as spa_app,
//         used_branches = its active branches.
//   2. apps/api/db/dev/seed-domains.sql, run by psql in the Compose `migrate` service (the only
//      holder of spa_migrator's password): the demo hostname row in tenant_domains (already made by
//      provisioning on a fresh seed; this step then only verifies it, and still maps older tenants). No application
//      code connects as spa_migrator, and spa_app keeps no privilege on that table.
// No audit event: fixtures are not a tenant-settings change by a user, and the AuditWriter catalog
// is closed. The fixture has no users yet (staff API, S1-13), so no role is assigned.
import { v7 as uuidv7 } from 'uuid';
import { eq, sql } from 'drizzle-orm';
import { branches, subscriptions, tenants } from './db/schema/index.js';
import {
  ensurePlan,
  findActivePlatformAdminId,
  tenantIdsByIdOrSlug,
} from './modules/platform/tenant-bootstrap.js';
import {
  DEV_SEED_PROVISION_TOKEN,
  type DevSeedProvisioning,
  type ProvisionedTenant,
  ProvisionError,
  type ProvisionInput,
} from './modules/platform/tenants/provision-tenant.service.js';
import { seedSystemRoles } from './modules/rbac/seed-system-roles.js';
import { type Tx, withTenant } from './platform/db/index.js';
import type { SeedFixture } from './seed.js';

/** For src/seed.ts, which ends every pool (spa_app's and spa_platform's) after its run. */
export { closeDatabase } from './platform/db/index.js';

const SEED_ERRORS = {
  SEED_FIXTURE_CONFLICT: 'the fixture tenant or branches exist with other values; left unchanged',
  // The platform stage committed nothing visible: its targetless ON CONFLICT skipped the insert
  // for another unique key (e.g. another tenant holds the slug), or the row is not this tenant's
  // (tenant-bootstrap.ts).
  SEED_TENANT_MISSING: 'the fixture tenant row is absent after the platform stage',
  // The plan code is absent after ensurePlan: the fixture plan's fixed id belongs to another code.
  SEED_PLAN_MISSING: 'the fixture plan is absent from the catalog after the platform stage',
  // No active platform admin: provisioning needs a real audit actor, the seed creates none.
  SEED_ADMIN_MISSING:
    'no active platform admin: run `make platform-admin ARGS="create --email E --name N"` first',
  SEED_PROVISION_FAILED: 'provisioning the fixture tenant failed; nothing was created',
  // A tenant row of an older seed (no owner): never completed silently, the dev database is reset.
  SEED_TENANT_INCOMPLETE:
    'the demo tenant exists without an owner (older seed): reset the dev database (`make down` with volumes, then `make up`) and seed again',
  SEED_SUBSCRIPTION_MISSING:
    'the fixture tenant has no subscription (an older dev seed made it; reset the dev database)',
} as const;

/** Stable code, fixed message: no id, name, SQL or credential. */
export class SeedError extends Error {
  override readonly name = 'SeedError';
  /** The underlying PROVISION_* code of SEED_PROVISION_FAILED (a fixed code, never a value). */
  readonly provisionCode?: string;
  constructor(
    readonly code: keyof typeof SEED_ERRORS = 'SEED_FIXTURE_CONFLICT',
    cause?: ProvisionError,
  ) {
    super(cause ? `${SEED_ERRORS[code]} [${cause.code}]` : SEED_ERRORS[code], cause && { cause });
    this.provisionCode = cause?.code;
  }
}

/**
 * The database's app.environment marker as spa_app sees it (null when unset): 'development' only on
 * the dev compose's Postgres. Read through withTenant (no tenant table touched), the seed's only
 * connection path.
 */
export async function databaseEnvironment(tenantId: string) {
  const { rows } = await withTenant(tenantId, (tx) =>
    tx.execute<{ env: string | null }>(
      sql`SELECT nullif(current_setting('app.environment', true), '') AS env`,
    ),
  );
  return rows[0]?.env ?? null;
}

/** Initializes the tenant's keys inside the given transaction (CryptoService.initialize). */
export type InitializeKeys = (tx: Tx, tenantId: string) => Promise<number>;

/** The provisioning entry the seed needs (ProvisionTenantService.provisionForSeed). */
export interface SeedProvisioner {
  provisionForSeed(input: ProvisionInput, seed: DevSeedProvisioning): Promise<ProvisionedTenant>;
  /** The audit actor; default: the oldest active platform admin (tests inject none). */
  findAdmin?(): Promise<string | undefined>;
}

/** Tenant ids holding the fixture's id or slug (directory read, tenant-bootstrap.ts). */
const directoryRows = (fixture: SeedFixture) =>
  tenantIdsByIdOrSlug(fixture.tenantId, fixture.slug).then((ids) => ids.map((id) => ({ id })));

/** Whether the tenant has an owner assignment (provision_tenant always makes one), as spa_app. */
const hasOwner = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM user_branch_roles AS ubr
           JOIN roles AS r ON r.id = ubr.role_id WHERE r.system_key = 'owner'`,
    );
    return (rows[0]?.n ?? 0) > 0;
  });

/**
 * Provisions the fixture tenant atomically (provision_tenant: tenant, domain, subscription, keys,
 * system roles, first branch, invited owner, audit) when neither its id nor its slug exists. An
 * existing tenant is never passed to the function; one with this id but no owner (a bare row of an
 * older seed) is SEED_TENANT_INCOMPLETE. Returns the one-time activation, or undefined.
 */
async function provisionIfAbsent(fixture: SeedFixture, provisioner: SeedProvisioner) {
  const { tenantId } = fixture;
  const existing = await directoryRows(fixture);
  if (existing.length > 0) {
    // A slug held by another tenant falls through to SEED_TENANT_MISSING in the tenant stage.
    if (existing.some((r) => r.id === tenantId) && !(await hasOwner(tenantId))) {
      throw new SeedError('SEED_TENANT_INCOMPLETE');
    }
    return undefined;
  }
  const adminId = await (provisioner.findAdmin ?? findActivePlatformAdminId)();
  if (adminId === undefined) throw new SeedError('SEED_ADMIN_MISSING');
  const planId = await ensurePlan(fixture.plan);
  if (planId === undefined) throw new SeedError('SEED_PLAN_MISSING');
  try {
    return await provisioner.provisionForSeed(
      {
        request: {
          slug: fixture.slug,
          name: fixture.name,
          planId,
          firstBranchName: fixture.branches[0]!.name,
          owner: { fullName: 'Chủ spa demo', email: `owner@${fixture.slug}.example.vn` },
        },
        adminId,
        ip: null,
        requestId: uuidv7(),
      },
      { token: DEV_SEED_PROVISION_TOKEN, tenantId, branchId: fixture.branches[0]!.id },
    );
  } catch (error) {
    const provisionError = error instanceof ProvisionError ? error : undefined;
    // A concurrent run provisioned it first: converge on its rows (and only then). The lookup is
    // guarded so a failing read never replaces the real error.
    if (provisionError?.code === 'PROVISION_TENANT_EXISTS') {
      const converged = await directoryRows(fixture)
        .then((rows) => rows.some((r) => r.id === tenantId))
        .catch(() => false);
      if (converged) return undefined;
    }
    throw new SeedError(
      'SEED_PROVISION_FAILED',
      provisionError ?? new ProvisionError('PROVISION_FAILED'),
    );
  }
}

/**
 * Creates (or validates) the fixture tenant and branches, initializes its keys, then ensures its
 * plan and subscription (S1-04d). Stages:
 *   0. a tenant absent by id and slug is provisioned ATOMICALLY by provision_tenant (S1-16g) with a
 *      real active platform admin as audit actor (SEED_ADMIN_MISSING when there is none; the seed
 *      never creates one). An existing tenant (also a bare row of an older seed) is never passed
 *      to the function;
 *   1. as spa_app (withTenant): the tenant validated, system roles, branches + keys (verified when
 *      provisioning made them; commit or roll back together);
 *   2. the plan when its code is absent (withPlatform), then the subscription when the tenant has
 *      none (withPlatformTenant), quotas copied from the plan's current row;
 *   3. as spa_app: the subscription read back and used_branches set to the active branch count.
 * Returns the newest DEK version and, for a tenant provisioned by this run, its one-time owner
 * activation (shown by the caller to the operator only). A rerun changes nothing after a complete
 * run; an existing plan or subscription (operator-edited quotas included) is never changed.
 */
export async function createSeedTenant(
  fixture: SeedFixture,
  initializeKeys: InitializeKeys,
  provisioner: SeedProvisioner,
  onActivation?: (activation: ProvisionedTenant['activation']) => void,
) {
  const { tenantId } = fixture;
  const provisioned = await provisionIfAbsent(fixture, provisioner);
  // Immediately: the link exists only in this return value, so hand it over before any later stage.
  if (provisioned) onActivation?.(provisioned.activation);
  const keyVersion = await withTenant(tenantId, async (tx) => {
    const tenant = await tx
      .select({ name: tenants.name, slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    if (tenant.length === 0) throw new SeedError('SEED_TENANT_MISSING');
    if (tenant[0]!.name !== fixture.name || tenant[0]!.slug !== fixture.slug) throw new SeedError();
    // First, so its RBAC revision row lock (rbac_revision_lock_current, migration 0022) serializes
    // concurrent runs before any other write.
    await seedSystemRoles(tx, tenantId);
    await tx
      .insert(branches)
      .values(fixture.branches.map((b) => ({ id: b.id, tenantId, name: b.name })))
      .onConflictDoNothing({ target: branches.id });
    // RLS: only this tenant's branches. A fixture id taken by another tenant is simply absent.
    const found = new Map(
      (await tx.select({ id: branches.id, name: branches.name }).from(branches)).map((b) => [
        b.id,
        b.name,
      ]),
    );
    if (fixture.branches.some((b) => found.get(b.id) !== b.name)) throw new SeedError();
    return initializeKeys(tx, tenantId);
  });
  if ((await ensurePlan(fixture.plan)) === undefined) throw new SeedError('SEED_PLAN_MISSING');
  // The subscription comes from provision_tenant; spa_platform cannot create one (0029): a legacy
  // dev tenant without it ends in SEED_SUBSCRIPTION_MISSING below (rebuild the dev database).
  await withTenant(tenantId, async (tx) => {
    const found = await tx.select({ id: subscriptions.id }).from(subscriptions);
    if (found.length === 0) throw new SeedError('SEED_SUBSCRIPTION_MISSING');
    // Explicit SQL: spa_app may UPDATE the counters only, not updated_at (Drizzle's $onUpdate).
    await tx.execute(
      sql`UPDATE subscriptions SET used_branches =
            (SELECT count(*) FROM branches WHERE status = 'active')`,
    );
  });
  return keyVersion;
}
