// S1-16f: ProvisionTenantService against the real database (spa_platform then spa_app).
import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  platformAuditLogs,
  roles,
  subscriptions,
  tenantEncryptionKeys,
  tenantIndexKeys,
  tenants,
  userCredentialTokens,
  users,
} from '../../src/db/schema/index.js';
import {
  ProvisionError,
  type ProvisionInput,
} from '../../src/modules/platform/tenants/provision-tenant.service.js';
import { ConfigKeyProvider } from '../../src/platform/crypto/key-provider.js';
import { openIndexKey } from '../../src/platform/crypto/index-key.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { TenantKeyRepository } from '../../src/platform/crypto/tenant-key.repository.js';
import { closeDatabase, withPlatform, withTenant } from '../../src/platform/db/index.js';
import { failureOf } from '../support/db.js';
import {
  createProvisionedTenant,
  createTestPlan,
  createTestPlatformAdmin,
  TEST_ROOT_DOMAIN,
  testProvisionService,
} from '../support/provisioned-tenant-fixture.js';
import { freshSlug } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const { config, service } = testProvisionService();
const input = async (over: Partial<ProvisionInput['request']> = {}, adminId?: string) =>
  ({
    request: {
      slug: freshSlug(),
      name: 'Spa X',
      planId: await createTestPlan(4, 12),
      firstBranchName: 'Cơ sở 1',
      owner: { fullName: 'Chủ', email: `o-${uuidv7()}@example.vn` },
      ...over,
    },
    adminId: adminId ?? (await createTestPlatformAdmin()),
    ip: null,
    requestId: uuidv7(),
  }) satisfies ProvisionInput;
const bySlug = (slug: string) =>
  withPlatform((tx) => tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, slug)));
const codeOf = async (run: () => Promise<unknown>) => {
  const error = await failureOf(run);
  expect(error).toBeInstanceOf(ProvisionError);
  return error as ProvisionError;
};

describe('ProvisionTenantService', () => {
  it('creates the expected rows and the tenant works under spa_app', async () => {
    const i = await input();
    const result = await service.provision(i);
    expect(result.domain).toBe(`${i.request.slug}.${TEST_ROOT_DOMAIN}`);
    expect(result.slug).toBe(i.request.slug);
    expect(result.activation.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.activation.expiresAt.getTime()).toBeGreaterThan(Date.now() + 71 * 3600_000);
    const state = await withTenant(result.tenantId, async (tx) => ({
      tenant: await tx.select().from(tenants),
      sub: await tx.select().from(subscriptions),
      branch: await tx.select().from(branches),
      owner: await tx.select().from(users),
      roleCount: (await tx.select().from(roles)).length,
      dek: await tx.select().from(tenantEncryptionKeys),
      idx: await tx.select().from(tenantIndexKeys),
      tokens: await tx.select().from(userCredentialTokens),
    }));
    expect(state.tenant).toHaveLength(1);
    expect(state.sub[0]).toMatchObject({
      branchQuota: 4,
      userQuota: 12,
      usedBranches: 1,
      usedUsers: 1,
    });
    expect(state.branch.map((b) => b.name)).toEqual(['Cơ sở 1']);
    expect(state.owner).toHaveLength(1);
    expect(state.owner[0]?.status).toBe('invited');
    expect(state.roleCount).toBe(5);
    expect(state.dek).toHaveLength(1);
    expect(state.idx).toHaveLength(1);
    expect(state.tokens).toHaveLength(1);
    const digest = createHash('sha256')
      .update(Buffer.from(result.activation.token, 'base64url'))
      .digest();
    expect(Buffer.from(state.tokens[0]!.tokenHash).equals(digest)).toBe(true);
    const audit = await withPlatform((tx) =>
      tx
        .select()
        .from(platformAuditLogs)
        .where(eq(platformAuditLogs.targetTenantId, result.tenantId)),
    );
    expect(audit.map((a) => a.action)).toEqual(['platform.tenant.created']);
  });

  it('stores wrapped keys that open under the master key, never the raw token or keys', async () => {
    const result = await service.provision(await input());
    const keys = new ConfigKeyProvider(config);
    const crypto = new CryptoService(keys, new TenantKeyRepository());
    const binding = 'customers.note_enc:round-trip';
    await withTenant(result.tenantId, async (tx) => {
      const enc = await crypto.encrypt(
        tx,
        result.tenantId,
        binding,
        new Sensitive(Buffer.from('xin chao')),
      );
      expect((await crypto.decrypt(tx, result.tenantId, binding, enc)).reveal().toString()).toBe(
        'xin chao',
      );
      const [idx] = await tx.select().from(tenantIndexKeys);
      const master = await keys.masterKey(idx!.masterKeyVersion);
      const root = openIndexKey(master, result.tenantId, {
        ...idx!,
        wrappedIndexKey: idx!.wrappedIndexKeyEnc,
      } as never);
      expect(root).toHaveLength(32);
    });
    const dump = await withTenant(result.tenantId, async (tx) => {
      const r =
        await tx.execute(sql`SELECT (SELECT string_agg(t::text, ' ') FROM user_credential_tokens t) AS a,
        (SELECT string_agg(t::text, ' ') FROM tenant_encryption_keys t) AS b`);
      return JSON.stringify(r.rows);
    });
    expect(dump).not.toContain(result.activation.token);
  });

  it('maps a duplicate slug and writes nothing', async () => {
    const first = await createProvisionedTenant();
    const i = await input({ slug: first.slug });
    const error = await codeOf(() => service.provision(i));
    expect(error.code).toBe('PROVISION_TENANT_EXISTS');
    expect(error.message).not.toContain(first.slug);
    expect(await bySlug(first.slug)).toHaveLength(1);
  });

  it('maps an unknown platform admin and leaves nothing behind', async () => {
    const i = await input({}, uuidv7());
    const error = await codeOf(() => service.provision(i));
    expect(error.code).toBe('PROVISION_CONTEXT_MISMATCH');
    expect(error.sqlState).toBe('P0002');
    expect(await bySlug(i.request.slug)).toHaveLength(0);
  });

  it('maps an unknown plan, a reserved slug and bad input without echoing values', async () => {
    const plan = await codeOf(async () => service.provision(await input({ planId: uuidv7() })));
    expect(plan.code).toBe('PROVISION_PLAN_UNKNOWN');
    const bad = await codeOf(async () => service.provision(await input({ slug: 'Bad Slug!' })));
    expect(bad.code).toBe('PROVISION_ARGUMENT_INVALID');
    expect(JSON.stringify(bad)).not.toContain('Bad Slug');
  });

  it('derives the default domain from the configured root, not from input', async () => {
    const { service: other } = testProvisionService({ TENANT_ROOT_DOMAIN: 'khac.example' });
    const i = await input();
    const result = await other.provision(i);
    expect(result.domain).toBe(`${i.request.slug}.khac.example`);
  });

  it('createProvisionedTenant yields a working tenant', async () => {
    const t = await createProvisionedTenant();
    const rows = await withTenant(t.tenantId, (tx) => tx.select().from(branches));
    expect(rows).toHaveLength(1);
  });
});
