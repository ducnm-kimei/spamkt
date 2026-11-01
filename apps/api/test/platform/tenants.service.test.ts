// S1-16k: PlatformTenantsService against the real database (spa_platform for the directory and the
// lifecycle definers, spa_app to read the result as the tenant). Every refusal is an AppException
// with a stable code; nothing outside the directory is readable; another tenant is "not found".
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { PlatformTenantsService } from '../../src/modules/platform/tenants/tenants.service.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { failureOf } from '../support/db.js';
import {
  createProvisionedTenant,
  createTestPlan,
  createTestPlatformAdmin,
  testProvisionService,
} from '../support/provisioned-tenant-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { freshSlug } from '../support/tenant-fixture.js';

const { config, service: provisioning } = testProvisionService();
const service = new PlatformTenantsService(provisioning, {
  ...config,
  platformHost: 'admin.spa.localhost',
  tenantRootDomain: 'spa.localhost',
});
let adminId = '';
const ctx = () => ({ adminId, ip: '203.0.113.5', requestId: uuidv7() });
const refusal = async (run: () => Promise<unknown>) => {
  const error = await failureOf(run);
  expect(error).toBeInstanceOf(AppException);
  const e = error as AppException;
  return `${e.getStatus()} ${e.code}`;
};

beforeAll(async () => {
  adminId = await createTestPlatformAdmin();
});
afterAll(closeDatabase);

describe('PlatformTenantsService', () => {
  it('lists newest first with cursor, status filter and name/slug search; only directory fields', async () => {
    const tag = freshSlug();
    const planId = await createTestPlan(3, 10);
    const made = [];
    for (const n of ['a', 'b', 'c']) {
      made.push(
        await createProvisionedTenant({ slug: `${tag}-${n}`, name: `Spa ${tag} ${n}`, planId }),
      );
    }
    const p1 = await service.list({ q: tag, limit: 2 });
    expect(p1.items.map((i) => i.slug)).toEqual([`${tag}-c`, `${tag}-b`]);
    expect(p1.nextCursor).toBe(p1.items[1]!.id);
    const p2 = await service.list({ q: tag, limit: 2, cursor: p1.nextCursor! });
    expect(p2.items.map((i) => i.slug)).toEqual([`${tag}-a`]);
    expect(p2.nextCursor).toBeNull();
    expect(p1.items[0]!.defaultHostname).toBe(`${tag}-c.spa.localhost`);
    expect(p1.items[0]!.subscription).toMatchObject({
      planId,
      branchQuota: 3,
      userQuota: 10,
      usedBranches: 1,
      usedUsers: 1,
    });
    expect(Object.keys(p1.items[0]!).sort()).toEqual([
      'createdAt',
      'defaultHostname',
      'id',
      'name',
      'slug',
      'status',
      'subscription',
    ]);
    await service.suspend(made[0]!.tenantId, ctx());
    expect((await service.list({ q: tag, status: 'suspended' })).items.map((i) => i.slug)).toEqual([
      `${tag}-a`,
    ]);
    // LIKE wildcards in the search are literal.
    expect((await service.list({ q: `${tag}%` })).items).toEqual([]);
    expect(await refusal(() => service.list({ cursor: 'not-an-id' }))).toBe('400 BAD_REQUEST');
  });

  it('returns the detail, 404 for an unknown or malformed id', async () => {
    const t = await createProvisionedTenant();
    const d = await service.get(t.tenantId);
    expect(d).toMatchObject({ id: t.tenantId, status: 'active', warnings: [] });
    expect(d.domains.map((x) => [x.hostname, x.isDefault])).toEqual([[t.domain, true]]);
    expect(await refusal(() => service.get(uuidv7()))).toBe('404 NOT_FOUND');
    expect(await refusal(() => service.get('nope'))).toBe('404 NOT_FOUND');
  });

  it('creates a tenant through provisioning and maps its refusals', async () => {
    const planId = await createTestPlan(2, 5);
    const slug = freshSlug();
    const created = await service.create(
      {
        slug,
        name: 'Spa mới',
        planId,
        firstBranchName: 'CS1',
        owner: { fullName: 'Chủ', email: `o-${uuidv7()}@example.vn` },
      },
      ctx(),
    );
    expect(created.tenant).toMatchObject({ slug, status: 'active' });
    expect(created.domain).toBe(`${slug}.spa.localhost`);
    expect(created.activation.token).toHaveLength(43);
    const base = {
      name: 'X',
      planId,
      firstBranchName: 'CS',
      owner: { fullName: 'C', email: `o-${uuidv7()}@example.vn` },
    };
    expect(await refusal(() => service.create({ ...base, slug }, ctx()))).toBe(
      '409 PROVISION_TENANT_EXISTS',
    );
    expect(await refusal(() => service.create({ ...base, slug: 'admin' }, ctx()))).toBe(
      '400 PROVISION_ARGUMENT_INVALID',
    );
    expect(
      await refusal(() => service.create({ ...base, slug: freshSlug(), planId: uuidv7() }, ctx())),
    ).toBe('422 PROVISION_PLAN_UNKNOWN');
  });

  it('suspends and reactivates; a second identical call is a 409; unknown tenant is 404', async () => {
    const t = await createProvisionedTenant();
    expect((await service.suspend(t.tenantId, ctx())).status).toBe('suspended');
    expect(await refusal(() => service.suspend(t.tenantId, ctx()))).toBe(
      '409 TENANT_STATE_CONFLICT',
    );
    expect((await service.reactivate(t.tenantId, ctx())).status).toBe('active');
    expect(await refusal(() => service.reactivate(t.tenantId, ctx()))).toBe(
      '409 TENANT_STATE_CONFLICT',
    );
    expect(await refusal(() => service.suspend(uuidv7(), ctx()))).toBe('404 NOT_FOUND');
    const cutoff = await withTenant(
      t.tenantId,
      async (tx) =>
        (await tx.execute<{ c: Date | null }>(sql`SELECT session_cutoff_at AS c FROM tenants`))
          .rows[0]!.c,
    );
    expect(cutoff).not.toBeNull();
  });

  it('changes the subscription: plan takes its quotas, below usage warns, unknown plan is 422', async () => {
    const t = await createProvisionedTenant();
    const plan = await createTestPlan(9, 90);
    const r1 = await service.changeSubscription(t.tenantId, { planId: plan }, ctx());
    expect(r1.subscription).toMatchObject({ planId: plan, branchQuota: 9, userQuota: 90 });
    expect(r1.warnings).toEqual([]);
    await withTenant(t.tenantId, (tx) =>
      tx.execute(sql`UPDATE subscriptions SET used_branches = 4, used_users = 4`),
    );
    const r2 = await service.changeSubscription(
      t.tenantId,
      { branchQuota: 2, userQuota: 3 },
      ctx(),
    );
    expect(r2.subscription).toMatchObject({ branchQuota: 2, userQuota: 3 });
    expect(r2.warnings).toEqual(['BRANCH_QUOTA_BELOW_USAGE', 'USER_QUOTA_BELOW_USAGE']);
    expect(
      await refusal(() => service.changeSubscription(t.tenantId, { planId: uuidv7() }, ctx())),
    ).toBe('422 PROVISION_PLAN_UNKNOWN');
  });

  it('adds and removes domains with the documented refusals', async () => {
    const a = await createProvisionedTenant();
    const b = await createProvisionedTenant();
    const host = `${freshSlug()}.example.vn`;
    const added = await service.addDomain(a.tenantId, host.toUpperCase(), ctx());
    expect(added).toMatchObject({ hostname: host, isDefault: false });
    expect(await refusal(() => service.addDomain(b.tenantId, host, ctx()))).toBe(
      '409 DOMAIN_TAKEN',
    );
    expect(await refusal(() => service.addDomain(a.tenantId, 'admin.spa.localhost', ctx()))).toBe(
      '422 DOMAIN_PROTECTED',
    );
    expect(await refusal(() => service.addDomain(a.tenantId, 'spa.localhost', ctx()))).toBe(
      '422 DOMAIN_PROTECTED',
    );
    expect(await refusal(() => service.addDomain(a.tenantId, 'x.spa.localhost', ctx()))).toBe(
      '422 DOMAIN_PROTECTED',
    );
    expect(await refusal(() => service.addDomain(a.tenantId, 'bad host', ctx()))).toBe(
      '400 BAD_REQUEST',
    );
    expect(await refusal(() => service.removeDomain(a.tenantId, a.domain, ctx()))).toBe(
      '409 DOMAIN_IS_DEFAULT',
    );
    expect(await refusal(() => service.removeDomain(b.tenantId, host, ctx()))).toBe(
      '404 NOT_FOUND',
    );
    await service.removeDomain(a.tenantId, host, ctx());
    expect((await service.get(a.tenantId)).domains.map((d) => d.hostname)).toEqual([a.domain]);
  });

  it('reissues the owner link once while invited; digest only; refused after activation', async () => {
    const t = await createProvisionedTenant();
    const link = await service.reissueOwnerLink(t.tenantId, ctx());
    expect(link.token).toHaveLength(43);
    expect(link.token).not.toBe(t.activation.token);
    expect(link.domain).toBe(t.domain);
    const live = await withTenant(
      t.tenantId,
      async (tx) =>
        (
          await tx.execute<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM user_credential_tokens WHERE consumed_at IS NULL`,
          )
        ).rows[0]!.n,
    );
    expect(live).toBe(1);
    await withTenant(t.tenantId, (tx) => tx.execute(sql`UPDATE users SET status = 'active'`));
    expect(await refusal(() => service.reissueOwnerLink(t.tenantId, ctx()))).toBe(
      '409 OWNER_NOT_INVITED',
    );
    expect(await refusal(() => service.reissueOwnerLink(uuidv7(), ctx()))).toBe('404 NOT_FOUND');
  });

  it('a failure after the definer ran rolls the new link back: the old link stays valid, no new audit', async () => {
    const t = await createProvisionedTenant();
    // No default domain: the answer could not carry a link.
    await asOwnerTenant(t.tenantId, (c) =>
      c.query('UPDATE tenant_domains SET is_default = false WHERE tenant_id = $1', [t.tenantId]),
    );
    const before = await withTenant(t.tenantId, async (tx) => ({
      live: (
        await tx.execute<{ id: string }>(
          sql`SELECT id FROM user_credential_tokens WHERE consumed_at IS NULL`,
        )
      ).rows,
      audits: (
        await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'platform.tenant.owner_link_issued'`,
        )
      ).rows[0]!.n,
    }));
    expect(before.live).toHaveLength(1);
    await expect(service.reissueOwnerLink(t.tenantId, ctx())).rejects.toThrow(
      'PLATFORM_OWNER_LINK_INCOMPLETE',
    );
    const after = await withTenant(t.tenantId, async (tx) => ({
      live: (
        await tx.execute<{ id: string }>(
          sql`SELECT id FROM user_credential_tokens WHERE consumed_at IS NULL`,
        )
      ).rows,
      audits: (
        await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'platform.tenant.owner_link_issued'`,
        )
      ).rows[0]!.n,
    }));
    expect(after).toEqual(before);
  });

  it('list() rejects a malformed cursor instead of throwing synchronously', async () => {
    const pending = service.list({ cursor: 'nope' });
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
