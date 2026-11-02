// Tenant lifecycle definers (S1-16j, migration 0028; CLAUDE.md invariants 1 (exception 3), 3 and 8,
// Q-14 (a), Q-17 (a), Q-19 (a)) as the runtime roles see them. Owner-side catalog, state machine and
// refusals: platform-lifecycle.test.sql. Here: spa_platform calls each function inside
// withPlatformTenant(<target>) and the result is read back as the tenant itself (spa_app, RLS on)
// and from the platform tables; spa_app / spa_relay hold no EXECUTE; another tenant's context, no
// context and the direct writes the functions replace are refused. Tenants are never deleted.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  closeDatabase,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { onFreshConnection, onRelayConnection, sqlState } from '../support/db.js';
import { createProvisionedTenant, createTestPlan } from '../support/provisioned-tenant-fixture.js';

const DENIED = '42501';
const digest = () => createHash('sha256').update(randomBytes(32)).digest();

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const e = ((error as { cause?: unknown }).cause ?? error) as {
      code?: string;
      message?: string;
    };
    return { code: e.code, message: e.message };
  }
  throw new Error('expected the call to fail');
}

/** A fixed SQL literal: a uuid string or the hex of a Buffer (never interpolated input). */
const literal = (v: string | Buffer): string =>
  Buffer.isBuffer(v)
    ? `decode('${v.toString('hex')}', 'hex')`
    : `'${v.replace(/[^0-9a-f-]/g, '')}'`;

let A: Awaited<ReturnType<typeof createProvisionedTenant>>;
let B: Awaited<ReturnType<typeof createProvisionedTenant>>;
let plan2 = '';

const suspend = (tenant: string, admin = A.adminId) =>
  withPlatformTenant(tenant, (tx) =>
    tx.execute(
      sql`SELECT public.platform_suspend_tenant(${tenant}::uuid, ${admin}::uuid, NULL, ${uuidv7()}::uuid)`,
    ),
  );

async function state(tenant: string) {
  return withPlatform(async (tx) => {
    const { rows } = await tx.execute<{ status: string }>(
      sql`SELECT status FROM tenants WHERE id = ${tenant}`,
    );
    return rows[0]?.status;
  });
}

beforeAll(async () => {
  A = await createProvisionedTenant();
  B = await createProvisionedTenant();
  plan2 = await createTestPlan(7, 40);
});
afterAll(async () => {
  await closeDatabase();
});

describe('platform tenant lifecycle definers as the runtime roles', () => {
  it('spa_app and spa_relay hold no EXECUTE; spa_platform cannot reach the private helpers', async () => {
    const calls = [
      [
        `SELECT public.platform_suspend_tenant($1::uuid, $2::uuid, NULL, NULL)`,
        [A.tenantId, A.adminId],
      ],
      [
        `SELECT public.platform_reactivate_tenant($1::uuid, $2::uuid, NULL, NULL)`,
        [A.tenantId, A.adminId],
      ],
      [
        `SELECT public.platform_change_subscription($1::uuid, $2::uuid, NULL, 1, NULL, NULL, NULL)`,
        [A.tenantId, A.adminId],
      ],
      [
        `SELECT public.platform_add_tenant_domain($1::uuid, $2::uuid, 'x.example.vn', NULL, NULL)`,
        [A.tenantId, A.adminId],
      ],
      [
        `SELECT public.platform_remove_tenant_domain($1::uuid, $2::uuid, 'x.example.vn', NULL, NULL)`,
        [A.tenantId, A.adminId],
      ],
      [
        `SELECT public.platform_reissue_owner_activation($1::uuid, $2::uuid, $3::bytea, NULL, NULL)`,
        [A.tenantId, A.adminId, digest()],
      ],
    ] as const;
    for (const [text, params] of calls) {
      expect(await sqlState(onFreshConnection((q) => q(text, [...params])))).toBe(DENIED);
      expect(await sqlState(onRelayConnection((q) => q(text, [...params])))).toBe(DENIED);
      expect(
        await sqlState(
          withTenant(A.tenantId, (tx) =>
            tx.execute(sql.raw(text.replace(/\$(\d)/g, (_, i) => literal(params[Number(i) - 1]!)))),
          ),
        ),
      ).toBe(DENIED);
    }
    for (const helper of [
      `SELECT public.platform_assert_target_context('${A.tenantId}'::uuid)`,
      `SELECT public.platform_new_uuid_v7()`,
    ]) {
      expect(
        await sqlState(withPlatformTenant(A.tenantId, (tx) => tx.execute(sql.raw(helper)))),
      ).toBe(DENIED);
    }
    expect(await state(A.tenantId)).toBe('active');
  });

  it('suspends and reactivates through withPlatformTenant; the tenant sees the audit, the cutoff stays', async () => {
    await suspend(A.tenantId);
    expect(await state(A.tenantId)).toBe('suspended');
    const first = await withTenant(A.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ c: string | null }>(
        sql`SELECT session_cutoff_at AS c FROM tenants WHERE id = ${A.tenantId}`,
      );
      return rows[0]!.c;
    });
    expect(first).not.toBeNull();
    expect((await failure(suspend(A.tenantId))).message).toBe('TENANT_STATE_CONFLICT');
    await withPlatformTenant(A.tenantId, (tx) =>
      tx.execute(
        sql`SELECT public.platform_reactivate_tenant(${A.tenantId}::uuid, ${A.adminId}::uuid, NULL, NULL)`,
      ),
    );
    const after = await withTenant(A.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ c: string | null; s: string }>(
        sql`SELECT session_cutoff_at AS c, status AS s FROM tenants WHERE id = ${A.tenantId}`,
      );
      const audit = await tx.execute<{ action: string; actor_kind: string }>(
        sql`SELECT action, actor_kind FROM audit_logs WHERE action LIKE 'platform.tenant.%' ORDER BY id`,
      );
      return { row: rows[0]!, actions: audit.rows.map((r) => `${r.actor_kind}:${r.action}`) };
    });
    expect(after.row.s).toBe('active');
    expect(String(after.row.c)).toBe(String(first));
    expect(after.actions).toEqual(
      expect.arrayContaining([
        'platform:platform.tenant.suspended',
        'platform:platform.tenant.reactivated',
      ]),
    );
    const platformRows = await withPlatform(
      async (tx) =>
        (
          await tx.execute<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM platform_audit_logs WHERE target_tenant_id = ${A.tenantId} AND action IN ('platform.tenant.suspended', 'platform.tenant.reactivated')`,
          )
        ).rows[0]!.n,
    );
    expect(platformRows).toBe(2);
  });

  it('refuses another tenant context, no context, and a tenant it does not target (42501), changing nothing', async () => {
    expect(
      (
        await failure(
          withPlatformTenant(A.tenantId, (tx) =>
            tx.execute(
              sql`SELECT public.platform_suspend_tenant(${B.tenantId}::uuid, ${A.adminId}::uuid, NULL, NULL)`,
            ),
          ),
        )
      ).code,
    ).toBe(DENIED);
    expect(await state(B.tenantId)).toBe('active');
    expect(
      (
        await failure(
          withPlatform((tx) =>
            tx.execute(
              sql`SELECT public.platform_reactivate_tenant(${B.tenantId}::uuid, ${A.adminId}::uuid, NULL, NULL)`,
            ),
          ),
        )
      ).code,
    ).toBe(DENIED);
    expect(await state(B.tenantId)).toBe('active');
    expect(
      (
        await failure(
          withPlatformTenant(A.tenantId, (tx) =>
            tx.execute(
              sql`SELECT public.platform_add_tenant_domain(${B.tenantId}::uuid, ${A.adminId}::uuid, 'forged.example.vn', NULL, NULL)`,
            ),
          ),
        )
      ).code,
    ).toBe(DENIED);
    expect(
      (
        await failure(
          withPlatformTenant(A.tenantId, (tx) =>
            tx.execute(
              sql`SELECT public.platform_reissue_owner_activation(${B.tenantId}::uuid, ${A.adminId}::uuid, ${digest()}::bytea, NULL, NULL)`,
            ),
          ),
        )
      ).code,
    ).toBe(DENIED);
    const hosts = await withPlatform(
      async (tx) =>
        (
          await tx.execute<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM tenant_domains WHERE hostname = 'forged.example.vn'`,
          )
        ).rows[0]!.n,
    );
    expect(hosts).toBe(0);
  });

  it('changes plan and quotas, manages domains and reissues the owner link; each audited in both places', async () => {
    await withPlatformTenant(A.tenantId, async (tx) => {
      await tx.execute(
        sql`SELECT public.platform_change_subscription(${A.tenantId}::uuid, ${A.adminId}::uuid, ${plan2}::uuid, NULL, 5, NULL, NULL)`,
      );
      await tx.execute(
        sql`SELECT public.platform_add_tenant_domain(${A.tenantId}::uuid, ${A.adminId}::uuid, 'lifecycle-a.example.vn', NULL, NULL)`,
      );
      await tx.execute(
        sql`SELECT public.platform_reissue_owner_activation(${A.tenantId}::uuid, ${A.adminId}::uuid, ${digest()}::bytea, NULL, NULL)`,
      );
    });
    const own = await withTenant(A.tenantId, async (tx) => {
      const sub = await tx.execute<{ plan_id: string; branch_quota: number; user_quota: number }>(
        sql`SELECT plan_id, branch_quota, user_quota FROM subscriptions`,
      );
      const live = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM user_credential_tokens WHERE purpose = 'activation' AND consumed_at IS NULL`,
      );
      return { sub: sub.rows[0]!, live: live.rows[0]!.n };
    });
    expect(own.sub).toEqual({ plan_id: plan2, branch_quota: 7, user_quota: 5 });
    expect(own.live).toBe(1);
    const platformActions = await withPlatform(async (tx) =>
      (
        await tx.execute<{ action: string }>(
          sql`SELECT action FROM platform_audit_logs WHERE target_tenant_id = ${A.tenantId} ORDER BY id`,
        )
      ).rows.map((r) => r.action),
    );
    expect(platformActions).toEqual(
      expect.arrayContaining([
        'platform.tenant.subscription_changed',
        'platform.tenant.domain_added',
        'platform.tenant.owner_link_issued',
      ]),
    );
    // The domain is routable only after COMMIT, and a domain of A cannot be removed from B's context.
    expect(
      (
        await failure(
          withPlatformTenant(B.tenantId, (tx) =>
            tx.execute(
              sql`SELECT public.platform_remove_tenant_domain(${B.tenantId}::uuid, ${B.adminId}::uuid, 'lifecycle-a.example.vn', NULL, NULL)`,
            ),
          ),
        )
      ).message,
    ).toBe('DOMAIN_NOT_FOUND');
    await withPlatformTenant(A.tenantId, (tx) =>
      tx.execute(
        sql`SELECT public.platform_remove_tenant_domain(${A.tenantId}::uuid, ${A.adminId}::uuid, 'lifecycle-a.example.vn', NULL, NULL)`,
      ),
    );
  });

  it('keeps the direct writes closed (0029): spa_platform cannot UPDATE status, name or any subscription column; the definers still run', async () => {
    for (const statement of [
      sql`UPDATE tenants SET status = 'suspended' WHERE id = ${A.tenantId}`,
      sql`UPDATE tenants SET name = 'X' WHERE id = ${A.tenantId}`,
      sql`UPDATE tenants SET session_cutoff_at = now() WHERE id = ${A.tenantId}`,
      sql`UPDATE subscriptions SET branch_quota = 1`,
      sql`UPDATE subscriptions SET plan_id = plan_id`,
      sql`INSERT INTO subscriptions (id, tenant_id, plan_id, branch_quota, user_quota)
           VALUES (gen_random_uuid(), ${A.tenantId}, ${plan2}, 1, 1)`,
    ]) {
      expect(
        (await failure(withPlatformTenant(A.tenantId, (tx) => tx.execute(statement)))).code,
      ).toBe(DENIED);
    }
    expect(
      (
        await failure(
          withTenant(A.tenantId, (tx) =>
            tx.execute(sql`UPDATE tenants SET session_cutoff_at = NULL WHERE id = ${A.tenantId}`),
          ),
        )
      ).code,
    ).toBe(DENIED);
    expect(
      (await failure(withPlatform((tx) => tx.execute(sql`SELECT session_cutoff_at FROM tenants`))))
        .code,
    ).toBe(DENIED);
    // The approved path works after all the refusals (it runs as the owner, not as spa_platform).
    await suspend(A.tenantId);
    expect(await state(A.tenantId)).toBe('suspended');
    await withPlatformTenant(A.tenantId, (tx) =>
      tx.execute(
        sql`SELECT public.platform_reactivate_tenant(${A.tenantId}::uuid, ${A.adminId}::uuid, NULL, NULL)`,
      ),
    );
    expect(await state(A.tenantId)).toBe('active');
  });

  it('keeps the routing table read-only for spa_platform (0030); the domain definers and lookup_tenant still work', async () => {
    const host = `direct-${uuidv7().slice(-12)}.example.vn`;
    for (const statement of [
      sql`INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES (gen_random_uuid(), ${A.tenantId}, ${host})`,
      sql`DELETE FROM tenant_domains WHERE tenant_id = ${A.tenantId}`,
      sql`TRUNCATE tenant_domains`,
      sql`UPDATE tenant_domains SET hostname = 'x.example.vn' WHERE tenant_id = ${A.tenantId}`,
    ]) {
      expect(
        (await failure(withPlatformTenant(A.tenantId, (tx) => tx.execute(statement)))).code,
      ).toBe(DENIED);
      expect((await failure(withPlatform((tx) => tx.execute(statement)))).code).toBe(DENIED);
    }
    // Reads stay (the directory detail lists the hostnames).
    const seen = await withPlatform(
      async (tx) =>
        (
          await tx.execute<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM tenant_domains WHERE tenant_id = ${A.tenantId}`,
          )
        ).rows[0]!.n,
    );
    expect(seen).toBeGreaterThanOrEqual(1);
    // The approved path adds and removes it (owner rights), and the routing function sees both.
    const lookup = (h: string) =>
      onFreshConnection(async (q) => (await q('SELECT public.lookup_tenant($1) AS t', [h]))[0]!.t);
    await withPlatformTenant(A.tenantId, (tx) =>
      tx.execute(
        sql`SELECT public.platform_add_tenant_domain(${A.tenantId}::uuid, ${A.adminId}::uuid, ${host}, NULL, NULL)`,
      ),
    );
    try {
      expect(await lookup(host)).toBe(A.tenantId);
    } finally {
      // Always remove it, so a failed assertion leaves no stray hostname behind.
      await withPlatformTenant(A.tenantId, (tx) =>
        tx.execute(
          sql`SELECT public.platform_remove_tenant_domain(${A.tenantId}::uuid, ${A.adminId}::uuid, ${host}, NULL, NULL)`,
        ),
      );
    }
    expect(await lookup(host)).toBeNull();
    expect(await lookup(A.domain)).toBe(A.tenantId);
  });
});
