// platform_record_tenant_audit (S1-16c, migration 0024; CLAUDE.md invariants 1 (exception 3) and 8,
// Q-17 (a)) as the runtime roles see it. Owner-side catalog, closed-catalogue and abuse checks:
// platform-tenant-audit.test.sql. spa_platform is the only role that may call the function; it
// cannot read or write audit_logs / outbox_events itself, so results are read back as the tenant
// (spa_app, withTenant) and from platform_audit_logs (spa_platform). spa_platform cannot delete
// tenants or audit rows: fixtures stay behind under fresh UUID v7 ids.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { platformAdmins } from '../../src/db/schema/index.js';
import {
  closeDatabase,
  type Tx,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { onFreshConnection, onRelayConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const DENIED = '42501';
const PLAN = uuidv7();
const CREATED = { planId: PLAN, branchQuota: 3, userQuota: 10 };
const HASH = `$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$${createHash('sha256').update('x').digest('base64url')}`;

const newAdmin = async () => {
  const id = uuidv7();
  await withPlatform((tx) =>
    tx.insert(platformAdmins).values({
      id,
      email: `audit-${id}@example.vn`,
      fullName: 'Quản trị nền tảng',
      passwordHash: HASH,
      totpSecretEnc: randomBytes(52),
    }),
  );
  return id;
};
const record = (
  tx: Tx,
  tenant: string,
  admin: string,
  action: string,
  over: { object?: string | null; before?: unknown; after?: unknown } = {},
) =>
  tx.execute<{ id: string }>(sql`
    SELECT public.platform_record_tenant_audit(${tenant}::uuid, ${admin}::uuid, ${action}::text,
      ${over.object ?? null}::uuid, ${over.before === undefined ? null : JSON.stringify(over.before)}::jsonb,
      ${over.after === undefined ? null : JSON.stringify(over.after)}::jsonb,
      '203.0.113.9'::inet, ${uuidv7()}::uuid) AS id`);
const created = (tx: Tx, tenant: string, admin: string) =>
  record(tx, tenant, admin, 'platform.tenant.created', { after: CREATED });
const tenantRows = (tenant: string) =>
  withTenant(tenant, async (tx) => ({
    audit: (
      await tx.execute(sql`SELECT id, outbox_event_id, actor_kind, actor_id, action, object_type,
        object_id, after FROM audit_logs`)
    ).rows,
    outbox: (await tx.execute(sql`SELECT id, event_type FROM outbox_events`)).rows,
  }));
const platformRows = (tenant: string) =>
  withPlatform(
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT id, admin_id, action FROM platform_audit_logs WHERE target_tenant_id = ${tenant}`,
        )
      ).rows,
  );

afterAll(async () => {
  await closeDatabase();
});

describe('platform_record_tenant_audit as spa_platform', () => {
  it('writes the audit row, its outbox event and the platform audit row in one call', async () => {
    const [tenant, admin] = [await createTestTenant(), await newAdmin()];
    const [row] = (await withPlatformTenant(tenant, (tx) => created(tx, tenant, admin))).rows;
    const id = row?.id;
    expect(await tenantRows(tenant)).toEqual({
      audit: [
        {
          id,
          outbox_event_id: id,
          actor_kind: 'platform',
          actor_id: admin,
          action: 'platform.tenant.created',
          object_type: 'tenant',
          object_id: tenant,
          after: CREATED,
        },
      ],
      outbox: [{ id, event_type: 'audit.platform.tenant.created' }],
    });
    expect(await platformRows(tenant)).toEqual([
      { id, admin_id: admin, action: 'platform.tenant.created' },
    ]);
  });

  it('needs the context of the target tenant: another, empty or no context fails (42501)', async () => {
    const [a, b, admin] = [await createTestTenant(), await createTestTenant(), await newAdmin()];
    const domain = { object: uuidv7() };
    // Inside withPlatformTenant(A), a call for B is refused: the context cannot be redirected.
    expect(
      await sqlState(
        withPlatformTenant(a, (tx) => record(tx, b, admin, 'platform.tenant.domain_added', domain)),
      ),
    ).toBe(DENIED);
    expect(
      await sqlState(
        withPlatform((tx) => record(tx, b, admin, 'platform.tenant.domain_added', domain)),
      ),
    ).toBe(DENIED);
    expect((await tenantRows(a)).audit).toEqual([]);
    expect((await tenantRows(b)).audit).toEqual([]);
    expect(await platformRows(b)).toEqual([]);
    // Under its own context it writes a row for B only, leaving the context as it found it.
    const during = await withPlatformTenant(b, async (tx) => {
      await record(tx, b, admin, 'platform.tenant.domain_added', domain);
      return (await tx.execute(sql`SELECT current_setting('app.tenant_id', true) AS t`)).rows[0]?.t;
    });
    expect(during).toBe(b);
    expect((await tenantRows(a)).audit).toEqual([]);
    expect((await tenantRows(b)).audit).toHaveLength(1);
    expect((await tenantRows(b)).audit[0]).toMatchObject({ object_type: 'tenant_domain' });
  });

  it('commits and rolls back with the caller transaction', async () => {
    const [tenant, admin] = [await createTestTenant(), await newAdmin()];
    await expect(
      withPlatformTenant(tenant, async (tx) => {
        await created(tx, tenant, admin);
        throw new Error('boom');
      }),
    ).rejects.toThrow();
    expect((await tenantRows(tenant)).audit).toEqual([]);
    expect((await tenantRows(tenant)).outbox).toEqual([]);
    expect(await platformRows(tenant)).toEqual([]);
  });

  it('fails closed for an unknown action, tenant, admin or shape, writing nothing', async () => {
    const [tenant, admin] = [await createTestTenant(), await newAdmin()];
    const call = (t: string, a: string, action: string, after?: unknown) =>
      sqlState(withPlatformTenant(t, (tx) => record(tx, t, a, action, { after })));
    expect(await call(tenant, admin, 'platform.tenant.deleted')).toBe('22023');
    expect(await call(tenant, admin, 'tenant.created', CREATED)).toBe('22023');
    expect(await call(tenant, admin, 'platform.tenant.created', { ...CREATED, token: 'abc' })).toBe(
      '22023',
    );
    expect(
      await call(tenant, admin, 'platform.tenant.created', { ...CREATED, planId: 'secret' }),
    ).toBe('22023');
    expect(await call(uuidv7(), admin, 'platform.tenant.created', CREATED)).toBe('P0002');
    expect(await call(tenant, uuidv7(), 'platform.tenant.created', CREATED)).toBe('P0002');
    expect((await tenantRows(tenant)).audit).toEqual([]);
    expect(await platformRows(tenant)).toEqual([]);
  });

  it('cannot read or write audit_logs, outbox_events or the helpers directly (42501)', async () => {
    const [tenant, admin] = [await createTestTenant(), await newAdmin()];
    for (const statement of [
      sql`SELECT 1 FROM audit_logs`,
      sql`SELECT 1 FROM outbox_events`,
      sql`INSERT INTO audit_logs (id, tenant_id, outbox_event_id, actor_kind, actor_id, action, object_type)
          VALUES (${uuidv7()}, ${tenant}, ${uuidv7()}, 'platform', ${admin}, 'platform.tenant.created', 'tenant')`,
      sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
          VALUES (${uuidv7()}, ${tenant}, 'audit.platform.tenant.created', 1, '{}')`,
      sql`SELECT public.platform_audit_shape_ok(NULL, NULL)`,
    ]) {
      expect(await sqlState(withPlatformTenant(tenant, (tx) => tx.execute(statement)))).toBe(
        DENIED,
      );
    }
  });
});

describe('platform_record_tenant_audit and the platform actor as other roles', () => {
  const call = `SELECT public.platform_record_tenant_audit($1::uuid, $2::uuid, 'platform.tenant.domain_added',
    $3::uuid, NULL, NULL, NULL, NULL)`;

  it('is refused to spa_app and spa_relay (42501), with or without a tenant context', async () => {
    const [tenant, admin] = [await createTestTenant(), await newAdmin()];
    const params = [tenant, admin, uuidv7()];
    expect(await sqlState(onFreshConnection((q) => q(call, params)))).toBe(DENIED);
    expect(await sqlState(onRelayConnection((q) => q(call, params)))).toBe(DENIED);
    expect(
      await sqlState(
        withTenant(tenant, (tx) =>
          tx.execute(sql`SELECT public.platform_record_tenant_audit(${tenant}::uuid, ${admin}::uuid,
            'platform.tenant.domain_added', ${uuidv7()}::uuid, NULL, NULL, NULL, NULL)`),
        ),
      ),
    ).toBe(DENIED);
    expect((await tenantRows(tenant)).audit).toEqual([]);
  });

  it('cannot be forged by tenant code: spa_app cannot insert a platform actor (42501)', async () => {
    const [tenant, admin] = [await createTestTenant(), await newAdmin()];
    const id = uuidv7();
    expect(
      await sqlState(
        withTenant(tenant, async (tx) => {
          await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
            VALUES (${id}, ${tenant}, 'audit.platform.tenant.created', 1, '{}')`);
          await tx.execute(sql`INSERT INTO audit_logs (id, tenant_id, outbox_event_id, actor_kind, actor_id,
            action, object_type) VALUES (${id}, ${tenant}, ${id}, 'platform', ${admin},
            'platform.tenant.created', 'tenant')`);
        }),
      ),
    ).toBe(DENIED);
  });

  it('keeps the rows append-only for spa_app (42501) and in their month partition', async () => {
    const [tenant, admin] = [await createTestTenant(), await newAdmin()];
    await withPlatformTenant(tenant, (tx) => created(tx, tenant, admin));
    for (const statement of [
      sql`UPDATE audit_logs SET action = 'x.y'`,
      sql`DELETE FROM audit_logs`,
      sql`TRUNCATE audit_logs`,
    ]) {
      expect(await sqlState(withTenant(tenant, (tx) => tx.execute(statement)))).toBe(DENIED);
    }
    const rows = await withTenant(
      tenant,
      async (tx) =>
        (
          await tx.execute(sql`SELECT tableoid::regclass::text AS part,
          'audit_logs_' || to_char(now() AT TIME ZONE 'UTC', '"y"YYYY"m"MM') AS expected FROM audit_logs`)
        ).rows,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.part).toBe(rows[0]?.expected);
  });
});
