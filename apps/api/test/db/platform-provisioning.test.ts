// provision_tenant (S1-16d, migration 0025; CLAUDE.md invariants 1 (exception 3), 3, 7 and 8,
// Q-14 (a), Q-17 (a)) as the runtime roles see it. Owner-side catalog, ordering, search_path and
// the all-in-SQL success path: platform-provisioning.test.sql. Here: spa_platform calls it inside
// withPlatformTenant(<new id>), results are read back as the new tenant (spa_app, withTenant, RLS
// on) and from the platform tables, and every refusal is checked with row counts in every table.
// Tenants are never deleted: fixtures stay behind under fresh UUID v7 ids.
import { createHash, randomBytes } from 'node:crypto';
import { SYSTEM_ROLE_KEYS, SYSTEM_ROLE_TEMPLATES } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { plans, platformAdmins, tenants } from '../../src/db/schema/index.js';
import {
  closeDatabase,
  type Tx,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import {
  loadAppDatabaseConfig,
  loadPlatformDatabaseConfig,
} from '../../src/platform/config/database.js';
import { onFreshConnection, onRelayConnection, sqlState } from '../support/db.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant, freshSlug } from '../support/tenant-fixture.js';

const DENIED = '42501';
const INVALID = '22023';
const HASH = `$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$${createHash('sha256').update('x').digest('base64url')}`;
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest();

interface Args {
  tenant: string;
  slug: string;
  name: string;
  domain: string | null;
  plan: string;
  branchQuota: number;
  userQuota: number;
  masterVersion: number;
  masterKcv: string;
  dek: Buffer | null;
  dekKcv: string;
  indexKey: Buffer | null;
  indexKcv: string;
  branch: string;
  branchName: string;
  owner: string;
  ownerName: string;
  email: string | null;
  phone: string | null;
  tokenHash: Buffer | null;
  admin: string;
  request: string;
}

let planId = '';
let adminId = '';
let retiredPlanId = '';

const fresh = (over: Partial<Args> = {}): Args => {
  const slug = over.slug ?? freshSlug();
  return {
    tenant: uuidv7(),
    slug,
    name: 'Spa Hoa Sen',
    domain: `${slug}.spa.test`,
    plan: planId,
    branchQuota: 3,
    userQuota: 10,
    masterVersion: 1,
    masterKcv: '0123456789abcdef',
    dek: randomBytes(64),
    dekKcv: 'fedcba9876543210',
    indexKey: randomBytes(64),
    indexKcv: '00112233aabbccdd',
    branch: uuidv7(),
    branchName: 'Cơ sở chính',
    owner: uuidv7(),
    ownerName: 'Nguyễn Chủ Spa',
    email: `owner-${uuidv7()}@example.vn`,
    phone: '+84901234567',
    tokenHash: sha256(randomBytes(32)),
    admin: adminId,
    request: uuidv7(),
    ...over,
  };
};

const call = (tx: Tx, a: Args) =>
  tx.execute<{ id: string }>(sql`SELECT public.provision_tenant(
    ${a.tenant}::uuid, ${a.slug}::text, ${a.name}::text, ${a.domain}::text, ${a.plan}::uuid,
    ${a.branchQuota}::int, ${a.userQuota}::int, ${a.masterVersion}::int, ${a.masterKcv}::text,
    ${a.dek}::bytea, ${a.dekKcv}::text, ${a.indexKey}::bytea, ${a.indexKcv}::text,
    ${a.branch}::uuid, ${a.branchName}::text, ${a.owner}::uuid, ${a.ownerName}::text,
    ${a.email}::text, ${a.phone}::text, ${a.tokenHash}::bytea, ${a.admin}::uuid,
    '203.0.113.9'::inet, ${a.request}::uuid) AS id`);
/** The caller of the platform: inside withPlatformTenant(<the new tenant>). */
const provision = (a: Args) => withPlatformTenant(a.tenant, (tx) => call(tx, a));

/** Rejection details of a failed call: SQLSTATE, fixed message and DETAIL (never a value). */
async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const e = ((error as { cause?: unknown }).cause ?? error) as {
      code?: string;
      message?: string;
      detail?: string;
    };
    return { code: e.code, message: e.message, detail: e.detail };
  }
  throw new Error('expected provision_tenant to fail');
}

const TENANT_TABLES = [
  'tenants',
  'branches',
  'subscriptions',
  'tenant_encryption_keys',
  'tenant_index_keys',
  'roles',
  'role_permissions',
  'users',
  'user_credentials',
  'user_branch_roles',
  'user_credential_tokens',
  'user_sessions',
  'rbac_revisions',
  'audit_logs',
  'outbox_events',
  // Default booking frame of the first branch (S16-02a, migration 0088).
  'services',
  'branch_services',
  'resources',
  'branch_booking_settings',
  'branch_opening_hours',
  // Default shifts and owner schedule (S16-04, migration 0089).
  'shift_templates',
  'shift_template_segments',
  'staff_weekly_schedules',
  // Default warehouse `Kho chính` of the first branch (S27-03, migration 0120).
  'warehouses',
] as const;

/** Row count of every table the function touches (and the sessions it must not), for one tenant. */
async function counts(
  tenant: string,
  domain: string | null = null,
): Promise<Record<string, number>> {
  const own = await withTenant(tenant, async (tx) => {
    const out: Record<string, number> = {};
    for (const table of TENANT_TABLES) {
      const { rows } = await tx.execute<{ n: number }>(
        sql.raw(`SELECT count(*)::int AS n FROM ${table}`),
      );
      out[table] = rows[0]!.n;
    }
    return out;
  });
  const platform = await withPlatform(async (tx) => ({
    tenantsDirectory: (
      await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenant))
    ).length,
    platformAudit: (
      await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM platform_audit_logs WHERE target_tenant_id = ${tenant}`,
      )
    ).rows[0]!.n,
    domains: (
      await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM tenant_domains WHERE tenant_id = ${tenant} OR hostname = ${domain ?? ''}`,
      )
    ).rows[0]!.n,
  }));
  return { ...own, ...platform };
}
const NOTHING = Object.fromEntries(
  [...TENANT_TABLES, 'tenantsDirectory', 'platformAudit', 'domains'].map((k) => [k, 0]),
);

beforeAll(async () => {
  planId = uuidv7();
  retiredPlanId = uuidv7();
  adminId = uuidv7();
  await withPlatform(async (tx) => {
    await tx.insert(plans).values([
      {
        id: planId,
        code: `p_${randomBytes(6).toString('hex')}`,
        name: 'Thử nghiệm',
        maxBranches: 3,
        maxUsers: 10,
      },
      {
        id: retiredPlanId,
        code: `r_${randomBytes(6).toString('hex')}`,
        name: 'Đã ngừng',
        maxBranches: 1,
        maxUsers: 2,
        active: false,
      },
    ]);
    await tx.insert(platformAdmins).values({
      id: adminId,
      email: `prov-${adminId}@example.vn`,
      fullName: 'Quản trị nền tảng',
      passwordHash: HASH,
      totpSecretEnc: randomBytes(52),
    });
  });
});

afterAll(async () => {
  await closeDatabase();
});

describe('provision_tenant: a new tenant', () => {
  it('creates exactly the expected rows, restores the context and writes its two audits', async () => {
    const raw = randomBytes(32);
    const a = fresh({ tokenHash: sha256(raw) });
    const during = await withPlatformTenant(a.tenant, async (tx) => {
      const { rows } = await call(tx, a);
      const ctx = await tx.execute<{ t: string }>(
        sql`SELECT current_setting('app.tenant_id', true) AS t`,
      );
      return { audit: rows[0]!.id, context: ctx.rows[0]!.t };
    });
    expect(during.context).toBe(a.tenant);

    const state = await withTenant(a.tenant, async (tx) => {
      const q = async (text: string) => (await tx.execute(sql.raw(text))).rows;
      return {
        tenant: await q(`SELECT id, tenant_id, name, slug, status FROM tenants`),
        branches: await q(`SELECT id, name, status FROM branches`),
        subscription: await q(
          `SELECT plan_id, branch_quota, user_quota, used_branches, used_users FROM subscriptions`,
        ),
        dek: await q(
          `SELECT key_version, master_key_version, master_key_kcv, encode(wrapped_dek_enc, 'hex') AS w, dek_kcv FROM tenant_encryption_keys`,
        ),
        index: await q(
          `SELECT master_key_version, master_key_kcv, encode(wrapped_index_key_enc, 'hex') AS w, index_key_kcv FROM tenant_index_keys`,
        ),
        users: await q(`SELECT id, full_name, email, phone_e164, status FROM users`),
        credentials: await q(`SELECT 1 FROM user_credentials`),
        sessions: await q(`SELECT 1 FROM user_sessions`),
        assignments: await q(`SELECT user_id, branch_id, role_id FROM user_branch_roles`),
        ownerRole: await q(`SELECT id FROM roles WHERE system_key = 'owner'`),
        tokens: await q(
          `SELECT user_id, purpose, encode(token_hash, 'hex') AS h, consumed_at, created_by,
                  expires_at - created_at AS ttl FROM user_credential_tokens`,
        ),
        revision: await q(`SELECT revision FROM rbac_revisions`),
        audit: await q(
          `SELECT id, outbox_event_id, actor_kind, actor_id, action, object_type, object_id, before, after FROM audit_logs ORDER BY action`,
        ),
        outbox: await q(`SELECT id, event_type, payload FROM outbox_events ORDER BY event_type`),
        settings: await q(
          `SELECT branch_id, min_lead_minutes, max_advance_days, slot_step_minutes, use_shifts,
                  auto_approve, version FROM branch_booking_settings`,
        ),
        hours: await q(
          `SELECT branch_id, weekday, opens_at::text AS opens_at, closes_at::text AS closes_at
             FROM branch_opening_hours ORDER BY weekday`,
        ),
        templates: await q(
          `SELECT t.preset_key, t.name, t.status, s.position, s.starts_local::text AS s,
                  s.ends_local::text AS e
             FROM shift_templates t JOIN shift_template_segments s ON s.template_id = t.id
            ORDER BY t.preset_key`,
        ),
        weekly: await q(
          `SELECT user_id, branch_id, weekday,
                  template_id = (SELECT id FROM shift_templates WHERE preset_key = 'full_day') AS full
             FROM staff_weekly_schedules ORDER BY weekday`,
        ),
        warehouses: await q(`SELECT branch_id, name, is_default, status, version FROM warehouses`),
        beds: await q(
          `SELECT branch_id, name, kind, capacity, status FROM resources ORDER BY name`,
        ),
        services: await q(
          `SELECT sample_key, name, category, description, duration_minutes, cleanup_minutes,
                  price_vnd, requires_doctor, resource_kind, sort_order, status
             FROM services ORDER BY sample_key`,
        ),
        branchServices: await q(
          `SELECT s.sample_key, bs.enabled, bs.duration_minutes, bs.cleanup_minutes
             FROM branch_services bs JOIN services s ON s.id = bs.service_id
            WHERE bs.branch_id = '${a.branch}' ORDER BY s.sample_key`,
        ),
        portal: await q(`SELECT 1 FROM portal_services`),
      };
    });
    expect(state.tenant).toEqual([
      { id: a.tenant, tenant_id: a.tenant, name: a.name, slug: a.slug, status: 'active' },
    ]);
    expect(state.branches).toEqual([{ id: a.branch, name: a.branchName, status: 'active' }]);
    // S27-03: the first branch gets the default warehouse, even without the inventory feature.
    expect(state.warehouses).toEqual([
      { branch_id: a.branch, name: 'Kho chính', is_default: true, status: 'active', version: 1 },
    ]);
    // The default booking frame of the first branch (B2, B3): never published to the customer app.
    expect(state.settings).toEqual([
      {
        branch_id: a.branch,
        min_lead_minutes: 60,
        max_advance_days: 30,
        slot_step_minutes: 30,
        use_shifts: false,
        auto_approve: false,
        version: 1,
      },
    ]);
    expect(state.hours).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        branch_id: a.branch,
        weekday,
        opens_at: '08:00:00',
        closes_at: '20:00:00',
      })),
    );
    expect(state.templates).toEqual([
      {
        preset_key: 'afternoon',
        name: 'Ca chiều',
        status: 'active',
        position: 1,
        s: '14:00:00',
        e: '20:00:00',
      },
      {
        preset_key: 'full_day',
        name: 'Cả ngày',
        status: 'active',
        position: 1,
        s: '08:00:00',
        e: '20:00:00',
      },
      {
        preset_key: 'morning',
        name: 'Ca sáng',
        status: 'active',
        position: 1,
        s: '08:00:00',
        e: '14:00:00',
      },
    ]);
    expect(state.weekly).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        user_id: a.owner,
        branch_id: a.branch,
        weekday,
        full: true,
      })),
    );
    expect(state.beds).toEqual(
      ['Giường 1', 'Giường 2'].map((name) => ({
        branch_id: a.branch,
        name,
        kind: 'bed',
        capacity: 1,
        status: 'active',
      })),
    );
    const sample = {
      category: 'Mẫu',
      description: 'Dịch vụ mẫu: sửa hoặc lưu trữ khi không dùng.',
      cleanup_minutes: 0,
      price_vnd: null,
      requires_doctor: false,
      resource_kind: 'bed',
      status: 'active',
    };
    expect(state.services).toEqual([
      {
        ...sample,
        sample_key: 'facial_basic',
        name: 'Mẫu - Chăm sóc da cơ bản',
        duration_minutes: 60,
        sort_order: 1,
      },
      {
        ...sample,
        sample_key: 'head_spa',
        name: 'Mẫu - Gội đầu dưỡng sinh',
        duration_minutes: 45,
        sort_order: 2,
      },
    ]);
    expect(state.branchServices).toEqual(
      ['facial_basic', 'head_spa'].map((sample_key) => ({
        sample_key,
        enabled: true,
        duration_minutes: null,
        cleanup_minutes: null,
      })),
    );
    expect(state.portal).toEqual([]);
    expect(state.subscription).toEqual([
      { plan_id: planId, branch_quota: 3, user_quota: 10, used_branches: 1, used_users: 1 },
    ]);
    expect(state.dek).toEqual([
      {
        key_version: 1,
        master_key_version: 1,
        master_key_kcv: a.masterKcv,
        w: a.dek!.toString('hex'),
        dek_kcv: a.dekKcv,
      },
    ]);
    expect(state.index).toEqual([
      {
        master_key_version: 1,
        master_key_kcv: a.masterKcv,
        w: a.indexKey!.toString('hex'),
        index_key_kcv: a.indexKcv,
      },
    ]);
    expect(state.users).toEqual([
      {
        id: a.owner,
        full_name: a.ownerName,
        email: a.email,
        phone_e164: a.phone,
        status: 'invited',
      },
    ]);
    // Invited: no password, no session. One chain-wide assignment of the owner role.
    expect(state.credentials).toEqual([]);
    expect(state.sessions).toEqual([]);
    expect(state.assignments).toEqual([
      { user_id: a.owner, branch_id: null, role_id: state.ownerRole[0]!.id },
    ]);
    // The activation token: the digest only, 72 hours, unused, no creating tenant user.
    expect(state.tokens).toHaveLength(1);
    expect(state.tokens[0]).toMatchObject({
      user_id: a.owner,
      purpose: 'activation',
      h: a.tokenHash!.toString('hex'),
      consumed_at: null,
      created_by: null,
    });
    expect(state.tokens[0]!.ttl).toBe('3 days');
    expect(state.revision).toHaveLength(1);
    // Two audit rows and two outbox events, no tenant user as actor: the frame copy of the first
    // branch (S16-11b), then platform.tenant.created (the id provision_tenant returns).
    const frameAudit = state.audit[0] as { id?: unknown } | undefined;
    expect(state.audit).toEqual([
      {
        id: expect.any(String),
        outbox_event_id: frameAudit?.id,
        actor_kind: 'platform',
        actor_id: adminId,
        action: 'platform.tenant.booking_defaults_applied',
        object_type: 'branch',
        object_id: a.branch,
        before: null,
        after: null,
      },
      {
        id: during.audit,
        outbox_event_id: during.audit,
        actor_kind: 'platform',
        actor_id: adminId,
        action: 'platform.tenant.created',
        object_type: 'tenant',
        object_id: a.tenant,
        before: null,
        after: { planId, branchQuota: 3, userQuota: 10 },
      },
    ]);
    expect(state.outbox).toHaveLength(2);
    expect(state.outbox[0]).toMatchObject({
      id: frameAudit?.id,
      event_type: 'audit.platform.tenant.booking_defaults_applied',
    });
    expect(state.outbox[1]).toMatchObject({
      id: during.audit,
      event_type: 'audit.platform.tenant.created',
    });
    // Platform side: the default domain and the platform audit row (same id).
    const platform = await withPlatform(async (tx) => ({
      domains: (
        await tx.execute(
          sql`SELECT hostname, is_default FROM tenant_domains WHERE tenant_id = ${a.tenant}`,
        )
      ).rows,
      audit: (
        await tx.execute(
          sql`SELECT id, admin_id, action FROM platform_audit_logs WHERE target_tenant_id = ${a.tenant}
               ORDER BY action`,
        )
      ).rows,
    }));
    expect(platform.domains).toEqual([{ hostname: a.domain, is_default: true }]);
    expect(platform.audit).toEqual([
      {
        id: frameAudit?.id,
        admin_id: adminId,
        action: 'platform.tenant.booking_defaults_applied',
      },
      { id: during.audit, admin_id: adminId, action: 'platform.tenant.created' },
    ]);
    // The host resolves to the new tenant through the routing function spa_app may call.
    const routed = await withTenant(a.tenant, (tx) =>
      tx.execute<{ t: string }>(sql`SELECT public.lookup_tenant(${a.domain}::text) AS t`),
    );
    expect(routed.rows[0]!.t).toBe(a.tenant);
    // Neither the raw token nor its digest appears in any audit or outbox payload.
    const trail = JSON.stringify([state.audit, state.outbox, platform.audit]);
    expect(trail).not.toContain(raw.toString('hex'));
    expect(trail).not.toContain(raw.toString('base64url'));
    expect(trail).not.toContain(a.tokenHash!.toString('hex'));
    expect(trail).not.toContain(a.owner);
  });

  it('seeds the five system roles with grants identical to SYSTEM_ROLE_TEMPLATES', async () => {
    const a = fresh();
    await provision(a);
    const { roles, grants } = await withTenant(a.tenant, async (tx) => ({
      roles: (
        await tx.execute<{ system_key: string; name: string; is_system: boolean; version: number }>(
          sql`SELECT system_key, name, is_system, version FROM roles ORDER BY system_key`,
        )
      ).rows,
      grants: (
        await tx.execute<{ system_key: string; permission_key: string; scope: string }>(
          sql`SELECT r.system_key, p.permission_key, p.scope FROM role_permissions p
              JOIN roles r ON r.tenant_id = p.tenant_id AND r.id = p.role_id`,
        )
      ).rows,
    }));
    expect(roles.map((r) => r.system_key)).toEqual([...SYSTEM_ROLE_KEYS].sort());
    for (const key of SYSTEM_ROLE_KEYS) {
      const template = SYSTEM_ROLE_TEMPLATES[key];
      expect(roles.find((r) => r.system_key === key)).toEqual({
        system_key: key,
        name: template.name,
        is_system: true,
        version: 1,
      });
      const stored = grants
        .filter((g) => g.system_key === key)
        .map((g) => `${g.permission_key}=${g.scope}`)
        .sort();
      const expected = Object.entries(template.grants)
        .map(([k, s]) => `${k}=${s}`)
        .sort();
      expect(stored).toEqual(expected);
    }
    expect(grants.filter((g) => g.system_key === 'owner')).toHaveLength(
      Object.keys(SYSTEM_ROLE_TEMPLATES.owner.grants).length,
    );
    // channel.connect exists on the owner and manager system roles only (invariant 3, 0093).
    expect(
      grants
        .filter((g) => g.permission_key === 'channel.connect')
        .map((g) => g.system_key)
        .sort(),
    ).toEqual(['manager', 'owner']);
  });

  it('keeps the owner role permanent after provisioning (grants cannot be added later)', async () => {
    const a = fresh();
    await provision(a);
    expect(
      await sqlState(
        withTenant(a.tenant, (tx) =>
          tx.execute(sql`DELETE FROM role_permissions WHERE permission_key = 'chat.view'
                         AND role_id = (SELECT id FROM roles WHERE system_key = 'owner')`),
        ),
      ),
    ).toBe(DENIED);
  });

  it('is invisible to other tenants and sees only its own rows (RLS isolation)', async () => {
    const [a, b] = [fresh(), fresh()];
    await provision(a);
    await provision(b);
    const other = await createTestTenant();
    for (const tenant of [other, b.tenant]) {
      const seen = await withTenant(tenant, async (tx) => {
        const n = async (table: string, where = 'true') =>
          (
            await tx.execute<{ n: number }>(
              sql.raw(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`),
            )
          ).rows[0]!.n;
        return {
          ofA: await Promise.all(
            [
              'branches',
              'roles',
              'role_permissions',
              'users',
              'user_branch_roles',
              'user_credential_tokens',
              'subscriptions',
              'tenant_encryption_keys',
              'tenant_index_keys',
              'audit_logs',
              'outbox_events',
              'rbac_revisions',
            ].map((t) => n(t, `tenant_id = '${a.tenant}'`)),
          ),
          tenants: await n('tenants'),
        };
      });
      expect(seen.ofA.every((c) => c === 0)).toBe(true);
      expect(seen.tenants).toBe(1); // its own row only
    }
    const mine = await counts(b.tenant);
    expect(mine).toMatchObject({
      tenants: 1,
      branches: 1,
      subscriptions: 1,
      tenant_encryption_keys: 1,
      tenant_index_keys: 1,
      roles: 5,
      users: 1,
      user_branch_roles: 1,
      user_credential_tokens: 1,
      warehouses: 1,
      audit_logs: 2,
      outbox_events: 2,
      platformAudit: 2,
      domains: 1,
    });
  });

  it('accepts an owner with only an email or only a phone', async () => {
    const [byEmail, byPhone] = [fresh({ phone: null }), fresh({ email: null })];
    await provision(byEmail);
    await provision(byPhone);
    expect((await counts(byEmail.tenant)).users).toBe(1);
    expect((await counts(byPhone.tenant)).users).toBe(1);
  });
});

describe('provision_tenant: who may call it', () => {
  it('is refused to spa_app and spa_relay (42501), writing nothing', async () => {
    const a = fresh();
    const text = `SELECT public.provision_tenant($1::uuid, $2, $3, $4, $5::uuid, 3, 10, 1, $6, $7::bytea, $8, $9::bytea, $10,
      $11::uuid, 'Cơ sở', $12::uuid, 'Chủ', 'o@example.vn', NULL, $13::bytea, $14::uuid, NULL, NULL)`;
    const params = [
      a.tenant,
      a.slug,
      a.name,
      a.domain,
      planId,
      a.masterKcv,
      a.dek,
      a.dekKcv,
      a.indexKey,
      a.indexKcv,
      a.branch,
      a.owner,
      a.tokenHash,
      adminId,
    ];
    expect(await sqlState(onFreshConnection((q) => q(text, params)))).toBe(DENIED);
    expect(await sqlState(onRelayConnection((q) => q(text, params)))).toBe(DENIED);
    expect(
      await sqlState(
        withTenant(a.tenant, (tx) =>
          tx.execute(sql`SELECT public.provision_tenant(${a.tenant}::uuid, ${a.slug}, ${a.name}, ${a.domain},
            ${planId}::uuid, 3, 10, 1, ${a.masterKcv}, ${a.dek}::bytea, ${a.dekKcv}, ${a.indexKey}::bytea,
            ${a.indexKcv}, ${a.branch}::uuid, 'Cơ sở', ${a.owner}::uuid, 'Chủ', 'o@example.vn', NULL,
            ${a.tokenHash}::bytea, ${adminId}::uuid, NULL, NULL)`),
        ),
      ),
    ).toBe(DENIED);
    expect(await counts(a.tenant, a.domain)).toEqual(NOTHING);
  });

  it('needs the context of the new tenant: another, empty or no context fails (42501)', async () => {
    const a = fresh();
    const other = uuidv7();
    expect((await failure(withPlatformTenant(other, (tx) => call(tx, a)))).code).toBe(DENIED);
    expect((await failure(withPlatform((tx) => call(tx, a)))).code).toBe(DENIED);
    expect(
      (await failure(withPlatformTenant(a.tenant, (tx) => call(tx, { ...a, tenant: other })))).code,
    ).toBe(DENIED);
    expect(await counts(a.tenant, a.domain)).toEqual(NOTHING);
    expect(await counts(other)).toEqual(NOTHING);
  });
});

describe('provision_tenant: never modifies an existing tenant', () => {
  it('refuses an existing id (23505) and leaves the tenant exactly as it was', async () => {
    const a = fresh();
    await provision(a);
    const before = await counts(a.tenant, a.domain);
    const row = (t: string) =>
      withTenant(t, async (tx) => (await tx.execute(sql`SELECT * FROM tenants`)).rows);
    const tenantBefore = await row(a.tenant);
    const again = fresh({ tenant: a.tenant });
    const f = await failure(provision(again));
    expect(f).toMatchObject({ code: '23505', message: 'PROVISION_TENANT_EXISTS' });
    expect(await counts(a.tenant, a.domain)).toEqual(before);
    expect(await row(a.tenant)).toEqual(tenantBefore);
  });

  it('refuses an existing id of a bare tenant too, without adding anything to it', async () => {
    const id = await createTestTenant('Bare');
    const f = await failure(provision(fresh({ tenant: id })));
    expect(f).toMatchObject({ code: '23505', message: 'PROVISION_TENANT_EXISTS' });
    const c = await counts(id);
    expect(c).toMatchObject({
      tenants: 1,
      branches: 0,
      roles: 0,
      users: 0,
      subscriptions: 0,
      warehouses: 0,
      audit_logs: 0,
    });
    expect(c.domains).toBe(0);
  });

  it('refuses an existing slug (23505): the other tenant keeps its row, the new id gets nothing', async () => {
    const a = fresh();
    await provision(a);
    const before = await counts(a.tenant, a.domain);
    const b = fresh({ slug: a.slug, domain: `${a.slug}.other.test` });
    expect(await failure(provision(b))).toMatchObject({
      code: '23505',
      message: 'PROVISION_TENANT_EXISTS',
    });
    expect(await counts(b.tenant, b.domain)).toEqual(NOTHING);
    expect(await counts(a.tenant, a.domain)).toEqual(before);
  });

  it('refuses a hostname held by any tenant (23505) and rolls the new tenant back', async () => {
    const holder = await createTestTenant('Holder');
    const b = fresh();
    await asOwnerTenant(holder, (c) =>
      c.query(`INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES ($1, $2, $3)`, [
        uuidv7(),
        holder,
        b.domain,
      ]),
    );
    expect(await failure(provision(b))).toMatchObject({
      code: '23505',
      message: 'PROVISION_DOMAIN_TAKEN',
    });
    const c = await counts(b.tenant);
    expect(c).toEqual(NOTHING);
    expect(
      (
        await withPlatform((tx) =>
          tx.execute<{ t: string }>(
            sql`SELECT tenant_id AS t FROM tenant_domains WHERE hostname = ${b.domain}`,
          ),
        )
      ).rows,
    ).toEqual([{ t: holder }]);
  });

  it('gives one winner when two calls race for the same slug or the same id', async () => {
    const slug = freshSlug();
    const [x, y] = [fresh({ slug }), fresh({ slug, domain: `${slug}.race.test` })];
    const raced = await Promise.allSettled([provision(x), provision(y)]);
    expect(raced.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [winner, loser] = raced[0]!.status === 'fulfilled' ? [x, y] : [y, x];
    expect((await counts(winner.tenant)).roles).toBe(5);
    expect(await counts(loser.tenant, loser.domain)).toMatchObject({ ...NOTHING, domains: 0 });

    const id = uuidv7();
    const [p, q] = [fresh({ tenant: id }), fresh({ tenant: id })];
    const second = await Promise.allSettled([provision(p), provision(q)]);
    expect(second.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const c = await counts(id);
    expect(c).toMatchObject({
      tenants: 1,
      roles: 5,
      users: 1,
      warehouses: 1,
      audit_logs: 2,
      platformAudit: 2,
      domains: 1,
    });
  });
});

describe('provision_tenant: refuses bad arguments and writes nothing', () => {
  const reserved = [
    'admin',
    'api',
    'www',
    'platform',
    'login',
    'localhost',
    'mobile',
    'beta',
    'sandbox',
    'autoconfig',
    'autodiscover',
  ];
  it.each(reserved)('refuses the reserved slug %s (22023)', async (slug) => {
    const a = fresh({ slug });
    expect(await failure(provision(a))).toMatchObject({
      code: INVALID,
      message: 'PROVISION_SLUG_RESERVED',
    });
    expect(await counts(a.tenant, a.domain)).toEqual(NOTHING);
  });

  const long = `a${'b'.repeat(40)}`;
  const cases: [string, Partial<Args>, string][] = [
    ['slug too short', { slug: 'ab' }, 'slug'],
    ['slug upper case', { slug: 'Spa-One' }, 'slug'],
    ['slug double hyphen', { slug: 'spa--one' }, 'slug'],
    ['slug leading hyphen', { slug: '-spaone' }, 'slug'],
    ['slug trailing hyphen', { slug: 'spaone-' }, 'slug'],
    ['slug underscore', { slug: 'spa_one' }, 'slug'],
    ['slug too long', { slug: long, domain: `${long}.spa.test` }, 'slug'],
    ['slug null', { slug: null as unknown as string }, 'slug'],
    ['blank name', { name: '   ' }, 'name'],
    ['domain not under the slug', { domain: 'other.spa.test' }, 'domain'],
    ['domain upper case', { domain: `${freshSlug()}.SPA.test`.toUpperCase() }, 'domain'],
    ['domain single label', { domain: 'localhost' }, 'domain'],
    ['domain ip literal', { domain: '10.0.0.1' }, 'domain'],
    ['domain null', { domain: null }, 'domain'],
    ['unset plan', { plan: null as unknown as string }, 'plan'],
    ['branch quota 0', { branchQuota: 0 }, 'branch_quota'],
    ['branch quota negative', { branchQuota: -1 }, 'branch_quota'],
    ['branch quota 10^9', { branchQuota: 1_000_000_000 }, 'branch_quota'],
    ['user quota 0', { userQuota: 0 }, 'user_quota'],
    ['master key version 0', { masterVersion: 0 }, 'master_key_version'],
    ['master kcv malformed', { masterKcv: 'XYZ' }, 'master_key_kcv'],
    ['missing wrapped DEK', { dek: null }, 'wrapped_dek'],
    ['empty wrapped DEK', { dek: Buffer.alloc(0) }, 'wrapped_dek'],
    ['a raw 32-byte key instead of a wrapped DEK', { dek: randomBytes(32) }, 'wrapped_dek'],
    ['dek kcv malformed', { dekKcv: '1234' }, 'dek_kcv'],
    ['missing wrapped index key', { indexKey: null }, 'wrapped_index_key'],
    [
      'a raw 32-byte key instead of a wrapped index key',
      { indexKey: randomBytes(32) },
      'wrapped_index_key',
    ],
    ['index kcv upper case', { indexKcv: 'AABBCCDDEEFF0011' }, 'index_key_kcv'],
    ['blank branch name', { branchName: ' ' }, 'branch'],
    ['blank owner name', { ownerName: '' }, 'owner'],
    ['owner without contact', { email: null, phone: null }, 'owner'],
    ['owner email upper case', { email: 'Owner@Example.vn' }, 'owner'],
    ['owner email malformed', { email: 'not-an-email' }, 'owner'],
    ['owner phone malformed', { phone: '0901234567' }, 'owner'],
    ['token hash missing', { tokenHash: null }, 'activation_token_hash'],
    ['token given raw-sized (31 bytes)', { tokenHash: randomBytes(31) }, 'activation_token_hash'],
    ['token hash 33 bytes', { tokenHash: randomBytes(33) }, 'activation_token_hash'],
  ];
  it.each(cases)('refuses %s (22023, names the argument only)', async (_label, over, argument) => {
    const a = fresh(over);
    const f = await failure(provision(a));
    expect(f).toMatchObject({
      code: INVALID,
      message: 'PROVISION_ARGUMENT_INVALID',
      detail: `argument: ${argument}`,
    });
    expect(await counts(a.tenant, a.domain ?? '')).toEqual(NOTHING);
  });

  it('never echoes a value in the error (owner contact, slug, hostname, keys)', async () => {
    const a = fresh({ email: 'Bad.Contact@Example.vn', ownerName: 'Tên Bí Mật' });
    const f = await failure(provision(a));
    const text = JSON.stringify(f);
    for (const secret of [a.email!, a.ownerName, a.slug, a.dek!.toString('hex'), a.phone!]) {
      expect(text).not.toContain(secret);
    }
  });

  it('refuses an unknown or retired plan (P0002) and an unknown admin (P0002)', async () => {
    for (const over of [{ plan: uuidv7() }, { plan: retiredPlanId }]) {
      const a = fresh(over);
      expect(await failure(provision(a))).toMatchObject({
        code: 'P0002',
        message: 'PROVISION_PLAN_UNKNOWN',
      });
      expect(await counts(a.tenant, a.domain)).toEqual(NOTHING);
    }
  });
});

describe('provision_tenant: plan row lock', () => {
  it('holds the plan FOR SHARE: a concurrent retirement waits for the provisioning transaction', async () => {
    const lockedPlan = uuidv7();
    await withPlatform((tx) =>
      tx.insert(plans).values({
        id: lockedPlan,
        code: `lk_${lockedPlan.replace(/-/g, '').slice(-10)}`,
        name: 'Khóa',
        maxBranches: 3,
        maxUsers: 10,
      }),
    );
    const a = fresh({ plan: lockedPlan });
    let retired = false;
    let retirement: Promise<unknown> = Promise.resolve();
    await withPlatformTenant(a.tenant, async (tx) => {
      await call(tx, a);
      // A separate spa_platform connection: withPlatform cannot nest inside this transaction.
      retirement = onRelayConnection(async (q) => {
        await q(`SET lock_timeout = '20s'`);
        await q('UPDATE plans SET active = false WHERE id = $1', [lockedPlan]);
        retired = true;
      }, loadPlatformDatabaseConfig(loadAppDatabaseConfig()));
      await new Promise((r) => setTimeout(r, 1000));
      expect(retired).toBe(false);
    });
    await retirement;
    expect(retired).toBe(true);
    const f = fresh({ plan: lockedPlan });
    expect(await failure(provision(f))).toMatchObject({ code: 'P0002' });
  });
});

describe('provision_tenant: one transaction with the caller', () => {
  it('leaves zero rows in every table when the audit (the last step) fails: unknown admin', async () => {
    const a = fresh({ admin: uuidv7() });
    expect(await failure(provision(a))).toMatchObject({ code: 'P0002' });
    expect(await counts(a.tenant, a.domain)).toEqual(NOTHING);
  });

  it('leaves zero rows when the audit fails for a disabled admin', async () => {
    const off = uuidv7();
    await withPlatform((tx) =>
      tx.insert(platformAdmins).values({
        id: off,
        email: `off-${off}@example.vn`,
        fullName: 'Đã khóa',
        passwordHash: HASH,
        totpSecretEnc: randomBytes(52),
        status: 'disabled',
      }),
    );
    const a = fresh({ admin: off });
    expect(await failure(provision(a))).toMatchObject({ code: 'P0002' });
    expect(await counts(a.tenant, a.domain)).toEqual(NOTHING);
  });

  it('rolls everything back when the caller fails after a successful call', async () => {
    const a = fresh();
    await expect(
      withPlatformTenant(a.tenant, async (tx) => {
        await call(tx, a);
        throw new Error('caller failed');
      }),
    ).rejects.toThrow();
    expect(await counts(a.tenant, a.domain)).toEqual(NOTHING);
    // The same ids and hostname can be provisioned afterwards: nothing was left behind.
    await provision(a);
    expect((await counts(a.tenant)).roles).toBe(5);
  });

  it('cannot be called inside a savepoint: the owner grants rule needs the top-level transaction', async () => {
    const a = fresh();
    const f = await failure(
      withPlatformTenant(a.tenant, async (tx) => {
        await tx.execute(sql`SAVEPOINT sp`);
        await call(tx, a);
      }),
    );
    expect(f.code).toBe(DENIED);
    expect(await counts(a.tenant, a.domain)).toEqual(NOTHING);
  });
});
