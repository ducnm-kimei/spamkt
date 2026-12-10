// S1-16f: ProvisionTenantService against the real database (spa_platform then spa_app).
import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { DbAccessError } from '../../src/platform/db/index.js';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  plans,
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
  toProvisionError,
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
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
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
    expect(audit.map((a) => a.action).sort()).toEqual([
      'platform.tenant.booking_defaults_applied',
      'platform.tenant.created',
    ]);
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
    // Neither the token nor its digest (hex or base64url) appears in any text of the tenant rows.
    const raw = Buffer.from(result.activation.token, 'base64url');
    const digest = createHash('sha256').update(raw).digest();
    const everything = await withTenant(result.tenantId, async (tx) => {
      const r = await tx.execute(sql`SELECT string_agg(t::text, ' ') AS a FROM (
        SELECT t::text FROM user_credential_tokens t UNION ALL SELECT t::text FROM tenant_encryption_keys t
        UNION ALL SELECT t::text FROM tenant_index_keys t UNION ALL SELECT t::text FROM users t
        UNION ALL SELECT t::text FROM tenants t) x(t)`);
      return JSON.stringify(r.rows);
    });
    // (The stored token hash is the digest by design; the raw token must be absent in any form.)
    for (const form of [raw.toString('hex'), raw.toString('base64'), result.activation.token])
      expect(everything).not.toContain(form);
    expect(everything).toContain(digest.toString('hex'));
    // The stored DEK and index key are wrapped: the plain keys (opened with the master key) are
    // not stored in the clear anywhere in the key rows.
    await withTenant(result.tenantId, async (tx) => {
      const [idx] = await tx.select().from(tenantIndexKeys);
      const master = await keys.masterKey(idx!.masterKeyVersion);
      const plainIndex = openIndexKey(master, result.tenantId, {
        ...idx!,
        wrappedIndexKey: idx!.wrappedIndexKeyEnc,
      } as never);
      const stored = Buffer.from(idx!.wrappedIndexKeyEnc);
      expect(stored.equals(Buffer.from(plainIndex))).toBe(false);
      expect(stored.includes(Buffer.from(plainIndex))).toBe(false);
      const plainHex = Buffer.from(plainIndex).toString('hex');
      expect(everything).not.toContain(plainHex);
      expect(everything).not.toContain(Buffer.from(plainIndex).toString('base64url'));
    });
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
    expect(error.code).toBe('PROVISION_ADMIN_UNKNOWN');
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

  it('maps a retired plan to PROVISION_PLAN_UNKNOWN', async () => {
    const planId = await createTestPlan();
    await withPlatform((tx) => tx.update(plans).set({ active: false }).where(eq(plans.id, planId)));
    const error = await codeOf(async () => service.provision(await input({ planId })));
    expect(error.code).toBe('PROVISION_PLAN_UNKNOWN');
  });

  it('maps SQL-side refusals that validation would normally stop', async () => {
    const i = await input();
    const reserved = await codeOf(() =>
      service.provisionValidated({ ...i.request, slug: 'admin' }, `admin.${TEST_ROOT_DOMAIN}`, i),
    );
    expect(reserved.code).toBe('PROVISION_SLUG_RESERVED');
    const first = await createProvisionedTenant();
    // The hostname of the new tenant is already registered to another tenant.
    const held = `${i.request.slug}.${TEST_ROOT_DOMAIN}`;
    await asOwnerTenant(first.tenantId, (c) =>
      c.query(
        `INSERT INTO tenant_domains (id, tenant_id, hostname, is_default) VALUES ($1, $2, $3, false)`,
        [uuidv7(), first.tenantId, held],
      ),
    );
    const taken = await codeOf(() => service.provisionValidated(i.request, held, i));
    expect(taken.code).toBe('PROVISION_DOMAIN_TAKEN');
    expect(taken.message).not.toContain(held);
    expect(await bySlug(i.request.slug)).toHaveLength(0);
  });

  it('maps fabricated errors whatever their wrapping, and never echoes them', () => {
    const pg = (message: string, code: string) => Object.assign(new Error(message), { code });
    const wrap = (cause: unknown) => new Error('Failed query: secret-sql', { cause });
    const cases: [unknown, string][] = [
      [pg('PROVISION_SLUG_RESERVED', '22023'), 'PROVISION_SLUG_RESERVED'],
      [wrap(pg('PROVISION_DOMAIN_TAKEN', '23505')), 'PROVISION_DOMAIN_TAKEN'],
      [wrap(wrap(pg('PROVISION_PLAN_UNKNOWN', 'P0002'))), 'PROVISION_PLAN_UNKNOWN'],
      [wrap(pg('x', 'P0002')), 'PROVISION_ADMIN_UNKNOWN'],
      [pg('x', '23505'), 'PROVISION_TENANT_EXISTS'],
      [pg('x', '22023'), 'PROVISION_ARGUMENT_INVALID'],
      [new Error('boom'), 'PROVISION_FAILED'],
      ['text', 'PROVISION_FAILED'],
      [new DbAccessError('TX_ABORTED'), 'PROVISION_FAILED'],
    ];
    for (const [error, code] of cases) {
      const mapped = toProvisionError(error);
      expect(mapped.code).toBe(code);
      expect(mapped.message).toBe(code);
      expect(mapped.cause).toBeUndefined();
    }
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
