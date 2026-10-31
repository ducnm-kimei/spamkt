// Platform tenant contracts (S1-16e): reserved-slug parity with migration 0025, slug/hostname
// rules, strict bodies, pagination bounds, warnings, error-code mapping, event catalogue.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PAGE_LIMIT_MAX,
  PLATFORM_RESERVED_SLUGS,
  PLATFORM_TENANT_ERROR_CODES,
  PLATFORM_TENANT_EVENTS,
  TENANT_DOMAINS_CHANGED,
  errorCodeSchema,
  hostnameSchema,
  ownerActivationReissueResponseSchema,
  platformTenantCreateRequestSchema,
  platformTenantEventSchema,
  platformTenantListQuerySchema,
  protectedHostnameSchema,
  provisionErrorCode,
  quotaWarnings,
  subscriptionChangeRequestSchema,
  tenantDomainRequestSchema,
  tenantSlugSchema,
  tenantSuspendRequestSchema,
} from './index.ts';

const id = '0199f000-0000-7000-8000-00000000a001';
const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const migration = readFileSync(
  fileURLToPath(
    new URL('../../../apps/api/db/migrations/0025_provision_tenant.sql', import.meta.url),
  ),
  'utf8',
);
const base = {
  slug: 'lotus-spa',
  name: 'Lotus Spa',
  planId: id,
  firstBranchName: 'Cơ sở 1',
  owner: { fullName: 'Nguyễn An', email: 'An@Example.com' },
};

describe('reserved slugs', () => {
  it('equal the list in provision_tenant (0025), in both directions', () => {
    const body = /reserved constant text\[\] := ARRAY\[([^\]]*)\]/.exec(migration)?.[1] ?? '';
    const sql = [...body.matchAll(/'([^']*)'/g)].map((m) => m[1]);
    expect(sql.length).toBeGreaterThan(50);
    expect(new Set(PLATFORM_RESERVED_SLUGS).size).toBe(PLATFORM_RESERVED_SLUGS.length);
    expect([...PLATFORM_RESERVED_SLUGS].sort()).toEqual([...sql].sort());
  });
  it('are refused by the slug schema; demo is allowed', () => {
    for (const s of PLATFORM_RESERVED_SLUGS) expect(ok(tenantSlugSchema, s)).toBe(false);
    expect(ok(tenantSlugSchema, 'demo')).toBe(true);
  });
  it('slug format matches the database', () => {
    for (const s of ['ab', 'a--b', '-ab', 'ab-', 'Abc', 'a_b', 'a'.repeat(41)])
      expect(ok(tenantSlugSchema, s)).toBe(false);
    for (const s of ['abc', 'a-b-c', 'a'.repeat(40), '123'])
      expect(ok(tenantSlugSchema, s)).toBe(true);
  });
});

describe('hostnames', () => {
  it('lower-cases and rejects trailing dot, ports, schemes, unicode and IPs', () => {
    expect(hostnameSchema.parse(' Lotus.Example.COM ')).toBe('lotus.example.com');
    expect(hostnameSchema.parse('xn--sa-9ua.vn')).toBe('xn--sa-9ua.vn');
    for (const h of [
      'a.com.',
      'a.com:443',
      'https://a.com',
      'spá.vn',
      '1.2.3.4',
      'com',
      'a..com',
      '-a.com',
      '',
    ])
      expect(ok(hostnameSchema, h)).toBe(false);
  });
  it('refuses configured protected hosts', () => {
    const s = protectedHostnameSchema(['admin.spa.localhost']);
    expect(ok(s, 'ADMIN.spa.localhost')).toBe(false);
    expect(ok(s, 'x.spa.localhost')).toBe(true);
  });
  it('domain body is strict', () => {
    expect(ok(tenantDomainRequestSchema, { hostname: 'a.vn', tenantId: id })).toBe(false);
    expect(tenantDomainRequestSchema.parse({ hostname: 'A.vn' })).toEqual({ hostname: 'a.vn' });
  });
});

describe('create request', () => {
  it('normalizes the owner and accepts quota overrides', () => {
    const r = platformTenantCreateRequestSchema.parse({ ...base, branchQuota: 5 });
    expect(r.owner.email).toBe('an@example.com');
    expect(r.branchQuota).toBe(5);
  });
  it('rejects overrides of tenant, domain, status, unknown keys and bad quotas', () => {
    for (const extra of [
      { tenantId: id },
      { domain: 'a.vn' },
      { status: 'active' },
      { branchQuota: 0 },
      { userQuota: 1e9 },
    ])
      expect(ok(platformTenantCreateRequestSchema, { ...base, ...extra })).toBe(false);
    expect(ok(platformTenantCreateRequestSchema, { ...base, slug: 'admin' })).toBe(false);
  });
  it('needs an owner email or phone', () => {
    expect(ok(platformTenantCreateRequestSchema, { ...base, owner: { fullName: 'An' } })).toBe(
      false,
    );
    expect(
      ok(platformTenantCreateRequestSchema, {
        ...base,
        owner: { fullName: 'An', phone: '0912345678' },
      }),
    ).toBe(true);
  });
});

describe('list query', () => {
  it('bounds pagination and filters', () => {
    expect(ok(platformTenantListQuerySchema, { limit: String(PAGE_LIMIT_MAX) })).toBe(true);
    expect(ok(platformTenantListQuerySchema, { limit: String(PAGE_LIMIT_MAX + 1) })).toBe(false);
    expect(ok(platformTenantListQuerySchema, { status: 'deleted' })).toBe(false);
    expect(ok(platformTenantListQuerySchema, { q: 'x'.repeat(101) })).toBe(false);
    expect(
      ok(platformTenantListQuerySchema, { status: 'suspended', q: ' spa ', cursor: 'abc' }),
    ).toBe(true);
  });
});

describe('subscription, suspend, owner link', () => {
  it('needs at least one subscription field and is strict', () => {
    expect(ok(subscriptionChangeRequestSchema, {})).toBe(false);
    expect(ok(subscriptionChangeRequestSchema, { planId: id })).toBe(true);
    expect(ok(subscriptionChangeRequestSchema, { userQuota: 3, usedUsers: 0 })).toBe(false);
  });
  it('warns when a quota is below usage', () => {
    expect(
      quotaWarnings({ branchQuota: 1, userQuota: 10, usedBranches: 2, usedUsers: 10 }),
    ).toEqual(['BRANCH_QUOTA_BELOW_USAGE']);
    expect(quotaWarnings({ branchQuota: 2, userQuota: 2, usedBranches: 2, usedUsers: 2 })).toEqual(
      [],
    );
  });
  it('suspend takes a closed reason', () => {
    expect(ok(tenantSuspendRequestSchema, { reason: 'non_payment' })).toBe(true);
    expect(ok(tenantSuspendRequestSchema, { reason: 'because I said so' })).toBe(false);
  });
  it('owner link response keeps the fragment-token contract', () => {
    const token = 'A'.repeat(42) + 'A';
    const good = {
      link: `https://x.spa-co.shop/activate#${token}`,
      expiresAt: '2026-11-03T00:00:00Z',
    };
    expect(ok(ownerActivationReissueResponseSchema, good)).toBe(true);
    expect(
      ok(ownerActivationReissueResponseSchema, { ...good, link: 'https://x.spa-co.shop/activate' }),
    ).toBe(false);
  });
});

describe('error codes', () => {
  it('are valid and map every provision_tenant message in 0025', () => {
    for (const c of Object.values(PLATFORM_TENANT_ERROR_CODES))
      expect(ok(errorCodeSchema, c)).toBe(true);
    const raised = new Set(
      [...migration.matchAll(/RAISE EXCEPTION '(PROVISION_[A-Z_]+)'/g)].map((m) => m[1]),
    );
    expect(raised.size).toBeGreaterThan(0);
    for (const m of raised) expect(provisionErrorCode(m!)).toBe(m);
    expect(provisionErrorCode('PROVISION_OTHER')).toBeUndefined();
    expect(provisionErrorCode('toString')).toBeUndefined();
  });
});

describe('events', () => {
  const at = '2026-10-31T00:00:00Z';
  it('domain change is closed and canonical', () => {
    const s = platformTenantEventSchema(TENANT_DOMAINS_CHANGED, 1)!;
    const e = { tenantId: id, domainId: id, hostname: 'A.vn', change: 'removed', changedAt: at };
    expect(s.parse(e)).toMatchObject({ hostname: 'a.vn' });
    expect(ok(s, { ...e, token: 'x' })).toBe(false);
    expect(ok(s, { ...e, change: 'renamed' })).toBe(false);
  });
  it('lifecycle events pin their status; unknown type/version are undefined', () => {
    const e = { tenantId: id, sessionCutoffAt: at, changedAt: at };
    expect(
      ok(platformTenantEventSchema('tenant.suspended', 1)!, { ...e, status: 'suspended' }),
    ).toBe(true);
    expect(ok(platformTenantEventSchema('tenant.suspended', 1)!, { ...e, status: 'active' })).toBe(
      false,
    );
    expect(
      ok(platformTenantEventSchema('tenant.reactivated', 1)!, { ...e, status: 'active' }),
    ).toBe(true);
    expect(platformTenantEventSchema('tenant.suspended', 2)).toBeUndefined();
    expect(platformTenantEventSchema('constructor', 1)).toBeUndefined();
    expect(Object.keys(PLATFORM_TENANT_EVENTS)).toHaveLength(3);
  });
});
