// Platform tenant contracts (S1-16e): reserved-slug parity with migration 0025, slug/hostname
// rules, strict bodies, pagination bounds, warnings, error-code mapping, event catalogue.
import { readFileSync, readdirSync } from 'node:fs';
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
  emptyBodyRequestSchema,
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
const migrationsDir = fileURLToPath(new URL('../../../apps/api/db/migrations/', import.meta.url));
/** The last migration (in file order) that creates provision_tenant, so a later redefinition wins. */
function latestProvisionMigration(): string {
  let files: string[];
  try {
    files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
  } catch (e) {
    throw new Error(`cannot read migrations at ${migrationsDir}: ${String(e)}`, { cause: e });
  }
  let found = '';
  for (const f of files) {
    const text = readFileSync(migrationsDir + f, 'utf8');
    if (/CREATE (OR REPLACE )?FUNCTION public\.provision_tenant\(/i.test(text)) found = text;
  }
  if (!found) throw new Error(`no migration in ${migrationsDir} defines public.provision_tenant`);
  return found;
}
const migration = latestProvisionMigration();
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
  it('rejects characters that fold into ASCII instead of folding them', () => {
    for (const h of ['\u212Aa.vn', 'a.\u212A.vn', 'spa.\u0130.vn', 'ＡＢ.vn'])
      expect(ok(hostnameSchema, h)).toBe(false);
  });
  it('refuses protected hosts and everything under the root domain', () => {
    const s = protectedHostnameSchema(['Admin.Spa-Co.Shop.', 'infra.example.net'], 'SPA-CO.shop.');
    for (const h of [
      'admin.spa-co.shop',
      'ADMIN.spa-co.shop',
      'infra.example.net',
      'spa-co.shop',
      'mail.spa-co.shop',
      'api.spa-co.shop',
      'other-slug.spa-co.shop',
      'a.b.spa-co.shop',
    ]) {
      const r = s.safeParse(h);
      expect(r.success).toBe(false);
      expect(r.error?.issues[0]?.message).toBe('DOMAIN_PROTECTED');
    }
    expect(s.parse('www.lotus.vn')).toBe('www.lotus.vn');
    expect(s.parse('notspa-co.shop')).toBe('notspa-co.shop');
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
  it('treats a blank q as no filter', () => {
    expect(platformTenantListQuerySchema.parse({ q: '   ' }).q).toBeUndefined();
    expect(platformTenantListQuerySchema.parse({ q: ' spa ' }).q).toBe('spa');
  });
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
  it('empty-body requests accept an absent body and stay strict', () => {
    expect(emptyBodyRequestSchema.parse(undefined)).toEqual({});
    expect(emptyBodyRequestSchema.parse({})).toEqual({});
    expect(ok(emptyBodyRequestSchema, { x: 1 })).toBe(false);
    expect(ok(emptyBodyRequestSchema, null)).toBe(false);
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
  it('timestamps accept Z and UTC offsets, not local times', () => {
    const s = platformTenantEventSchema(TENANT_DOMAINS_CHANGED, 1)!;
    const e = { tenantId: id, domainId: id, hostname: 'a.vn', change: 'added' };
    for (const t of [
      '2026-10-31T00:00:00Z',
      '2026-10-31T00:00:00+00:00',
      '2026-10-31T07:00:00+07:00',
    ])
      expect(ok(s, { ...e, changedAt: t })).toBe(true);
    expect(ok(s, { ...e, changedAt: '2026-10-31T00:00:00' })).toBe(false);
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
