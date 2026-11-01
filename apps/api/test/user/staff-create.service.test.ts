// Staff creation (S1-13e) against the real schema as spa_app under RLS: the four authorization
// cases, escalation attempts, quota boundary, races on the last slot and on one identifier,
// rollback of every effect when the audit or the activation token fails, tenant isolation and no
// token material in audit rows.
import { sql } from 'drizzle-orm';
import { staffCreateRequestSchema } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  branches,
  plans,
  rolePermissions,
  roles,
  subscriptions,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { credentialTokenDigest } from '../../src/modules/auth/credential-token.repository.js';
import type { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionChanges } from '../../src/modules/rbac/permission-change.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { StaffCreateService } from '../../src/modules/user/staff-create.service.js';
import {
  closeDatabase,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { createBareTenant } from '../support/bare-tenant-fixture.js';

const tokenFault = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/modules/auth/credential-link.service.js', async (original) => {
  const real = await original<typeof import('../../src/modules/auth/credential-link.service.js')>();
  return {
    ...real,
    issueCredentialLink: async (...args: Parameters<typeof real.issueCredentialLink>) => {
      const out = await real.issueCredentialLink(...args); // the token row exists, then it fails
      if (tokenFault.on) throw new Error('token failure');
      return out;
    },
  };
});

afterAll(closeDatabase);

/** Fails on the audit action named in `failOn` (after the SQL of the earlier steps ran). */
class FlakyAudit extends AuditWriter {
  failOn: string | undefined;
  override async record(...args: Parameters<AuditWriter['record']>) {
    if (args[1].action === this.failOn) throw new Error('audit failure');
    return super.record(...args);
  }
}
const writer = new FlakyAudit();
const invalidate = vi.fn(async () => true);
const service = new StaffCreateService(
  writer,
  new PermissionChanges({ invalidate } as unknown as PermissionCache, writer, {
    warn: () => undefined,
  }),
);
beforeEach(() => {
  writer.failOn = undefined;
  tokenFault.on = false;
  invalidate.mockClear();
});

const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );

/** quota: users the plan allows; null: no subscription row. Existing non-disabled users: 3. */
async function fixture(quota: number | null = 50) {
  const tenantId = await createBareTenant('Spa staff create');
  const [b1, b2] = [uuidv7(), uuidv7()];
  const ids = Object.fromEntries(
    ['owner', 'mgr', 'sale', 'gone'].map((k) => [k, uuidv7()]),
  ) as Record<string, string>;
  const exportRole = uuidv7();
  if (quota !== null) {
    const planId = uuidv7();
    await withPlatform((tx) =>
      tx.insert(plans).values({
        id: planId,
        code: `sc_${planId.slice(-12)}`,
        name: 'P',
        maxBranches: 9,
        maxUsers: 99,
      }),
    );
    await withPlatformTenant(tenantId, (tx) =>
      tx.insert(subscriptions).values({ tenantId, planId, branchQuota: 9, userQuota: quota }),
    );
  }
  const sys = await withTenant(tenantId, async (tx) => {
    const s = await seedSystemRoles(tx, tenantId);
    await tx.insert(branches).values([
      { id: b1, tenantId, name: 'CS1' },
      { id: b2, tenantId, name: 'CS2' },
    ]);
    await tx.insert(roles).values({ id: exportRole, tenantId, name: 'Xuat' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: exportRole, permissionKey: 'customer.export', scope: 'branch' });
    await tx.insert(users).values(
      Object.entries(ids).map(([k, id]) => ({
        id,
        tenantId,
        fullName: k,
        email: `${k}-${id.slice(-8)}@spa.vn`,
        status: k === 'gone' ? ('disabled' as const) : ('active' as const),
        disabledAt: k === 'gone' ? new Date() : null,
      })),
    );
    await tx.insert(userBranchRoles).values([
      { tenantId, userId: ids.owner!, branchId: null, roleId: s.owner },
      { tenantId, userId: ids.mgr!, branchId: b1, roleId: s.manager },
      { tenantId, userId: ids.sale!, branchId: b1, roleId: s.sale },
    ]);
    if (quota !== null) await tx.execute(sql`UPDATE subscriptions SET used_users = 3`);
    return s;
  });
  const actor = (k: string) => ({ tenantId, userId: ids[k]! });
  return { tenantId, b1, b2, ids, sys, exportRole, actor };
}
type Fx = Awaited<ReturnType<typeof fixture>>;

let seq = 0;
const input = (fx: Fx, over: Record<string, unknown> = {}) =>
  staffCreateRequestSchema.parse({
    fullName: 'Nhan vien moi',
    email: `new${++seq}-${uuidv7().slice(-8)}@spa.vn`,
    assignments: [{ branchId: fx.b1, roleId: fx.sys.sale }],
    ...over,
  });
const create = (fx: Fx, k: string, over: Record<string, unknown> = {}) =>
  service.create(fx.actor(k), input(fx, over));

/** Everything creation may write, counted for the tenant. */
const state = (fx: Fx) =>
  withTenant(fx.tenantId, async (tx) => {
    const { rows } = await tx.execute<Record<string, number>>(sql`
      SELECT (SELECT count(*) FROM users)::int AS users,
             (SELECT count(*) FROM user_branch_roles)::int AS assignments,
             (SELECT count(*) FROM user_credential_tokens)::int AS tokens,
             (SELECT count(*) FROM audit_logs)::int AS audits,
             (SELECT count(*) FROM outbox_events)::int AS outbox,
             (SELECT count(*) FROM users WHERE status <> 'disabled')::int AS live,
             coalesce((SELECT used_users FROM subscriptions), -1)::int AS used`);
    return rows[0]!;
  });

describe('success', () => {
  it('creates an invited user with assignments, token, counter, audit and cache invalidation', async () => {
    const fx = await fixture();
    const before = await state(fx);
    const out = await create(fx, 'owner', {
      phone: '0901234567',
      assignments: [
        { branchId: fx.b1, roleId: fx.sys.manager },
        { branchId: null, roleId: fx.sys.sale },
      ],
    });
    const after = await state(fx);
    expect(after).toMatchObject({
      users: before.users! + 1,
      assignments: before.assignments! + 2,
      tokens: 1,
      live: 4,
      used: 4, // stale 3 repaired to the live count
    });
    expect(invalidate).toHaveBeenCalledWith(fx.tenantId, [out.userId]);
    expect(out.activation.token.length).toBeGreaterThan(20);
    await withTenant(fx.tenantId, async (tx) => {
      const { rows } = await tx.execute<Record<string, unknown>>(sql`
        SELECT u.status, u.phone_e164, t.purpose, t.created_by::text AS by,
               extract(epoch FROM t.expires_at - t.created_at)::int AS ttl, t.token_hash,
               (SELECT count(*) FROM user_credentials WHERE user_id = u.id)::int AS creds
          FROM users u JOIN user_credential_tokens t ON t.user_id = u.id WHERE u.id = ${out.userId}`);
      expect(rows[0]).toMatchObject({
        status: 'invited',
        phone_e164: '+84901234567',
        purpose: 'activation',
        by: fx.ids.owner,
        ttl: 72 * 3600,
        creds: 0,
      });
      expect(
        (rows[0]!.token_hash as Buffer).equals(credentialTokenDigest(out.activation.token)),
      ).toBe(true);
      const audit = await tx.execute<{ action: string }>(
        sql`SELECT action FROM audit_logs WHERE object_id = ${out.userId} ORDER BY action`,
      );
      expect(audit.rows.map((r) => r.action)).toEqual([
        'user.activation_link_created',
        'user.created',
        'user_role.assigned',
        'user_role.assigned',
      ]);
      // Neither the raw token nor its digest appears in any audit row or outbox payload.
      const dump = JSON.stringify([
        (await tx.execute(sql`SELECT * FROM audit_logs`)).rows,
        (await tx.execute(sql`SELECT * FROM outbox_events`)).rows,
      ]);
      const digest = credentialTokenDigest(out.activation.token).toString('hex');
      for (const secret of [out.activation.token, digest, 'Nhan vien moi', '0901234567']) {
        expect(dump).not.toContain(secret);
      }
    });
  });

  it('allows the same identifier in another tenant', async () => {
    const [a, b] = [await fixture(), await fixture()];
    const email = `same-${uuidv7().slice(-8)}@spa.vn`;
    expect(await status(create(a, 'owner', { email }))).toBe(200);
    expect(await status(create(b, 'owner', { email }))).toBe(200);
  });
});

describe('authorization', () => {
  it('403 without user.manage, 404 outside the scope, success inside it', async () => {
    const fx = await fixture();
    expect(await status(create(fx, 'sale'))).toBe('403 PERMISSION_DENIED');
    expect(
      await status(create(fx, 'mgr', { assignments: [{ branchId: fx.b2, roleId: fx.sys.sale }] })),
    ).toBe('404 NOT_FOUND');
    expect(
      await status(create(fx, 'mgr', { assignments: [{ branchId: null, roleId: fx.sys.sale }] })),
    ).toBe('404 NOT_FOUND');
    expect(await status(create(fx, 'mgr'))).toBe(200);
    expect(await status(service.create({ ...fx.actor('mgr'), userId: uuidv7() }, input(fx)))).toBe(
      '403 PERMISSION_DENIED',
    );
  });

  it('refuses escalation at creation and writes nothing', async () => {
    const fx = await fixture();
    const before = await state(fx);
    const attempts: [string, Record<string, unknown>, string][] = [
      ['mgr', { assignments: [{ branchId: fx.b1, roleId: fx.exportRole }] }, '403 ROLE_ESCALATION'],
      ['mgr', { assignments: [{ branchId: fx.b1, roleId: fx.sys.owner }] }, '403 ROLE_ESCALATION'],
      ['mgr', { assignments: [{ branchId: null, roleId: fx.sys.owner }] }, '404 NOT_FOUND'],
      ['owner', { assignments: [{ branchId: fx.b1, roleId: fx.sys.owner }] }, ''],
    ];
    for (const [k, over, expected] of attempts) {
      const got = await status(create(fx, k, over));
      if (expected === '') expect(got).not.toBe(200);
      else expect(got).toBe(expected);
    }
    expect(await state(fx)).toEqual(before);
  });
});

describe('quota and identifiers', () => {
  it('re-validates the input itself: 400 for an invalid email / non-E.164 phone, nothing written; normalizes the rest', async () => {
    const fx = await fixture();
    const base = { fullName: 'X', assignments: [{ branchId: fx.b1, roleId: fx.sys.sale }] };
    for (const bad of [{ email: 'not-an-email' }, { phone: '12345' }]) {
      expect(await status(service.create(fx.actor('owner'), { ...base, ...bad } as never))).toBe(
        '400 BAD_REQUEST',
      );
    }
    const n = await withTenant(fx.tenantId, (tx) =>
      tx.execute(sql`SELECT count(*)::int AS n FROM users`),
    );
    expect((n.rows[0] as { n: number }).n).toBe(4);
    const ok = await service.create(fx.actor('owner'), {
      ...base,
      email: ` Mixed${seq}@Spa.VN `,
    } as never);
    const row = await withTenant(fx.tenantId, (tx) =>
      tx.execute(sql`SELECT email FROM users WHERE id = ${ok.userId}`),
    );
    expect((row.rows[0] as { email: string }).email).toBe(`mixed${seq}@spa.vn`);
  });

  it('409 SUBSCRIPTION_MISSING without a subscription row', async () => {
    const fx = await fixture(null);
    expect(await status(create(fx, 'owner'))).toBe('409 SUBSCRIPTION_MISSING');
  });

  it('boundary: fills the last slot (invited counts), then 409; disabled users do not count', async () => {
    const fx = await fixture(4);
    expect(await status(create(fx, 'owner'))).toBe(200);
    const full = await state(fx);
    expect(await status(create(fx, 'owner'))).toBe('409 USER_QUOTA_EXCEEDED');
    expect(await state(fx)).toEqual(full);
    expect(full).toMatchObject({ live: 4, used: 4 });
  });

  it('two creates racing the last slot: exactly one wins, no deadlock', async () => {
    const fx = await fixture(4);
    const results = await Promise.all([create(fx, 'owner'), create(fx, 'mgr')].map(status));
    expect(results.sort()).toEqual([200, '409 USER_QUOTA_EXCEEDED']);
    expect(await state(fx)).toMatchObject({ live: 4, used: 4, tokens: 1 });
  });

  it('two creates racing one identifier: one wins, the other is USER_IDENTIFIER_TAKEN', async () => {
    const fx = await fixture();
    const phone = '0912345678';
    const results = await Promise.all(
      [create(fx, 'owner', { phone }), create(fx, 'mgr', { phone })].map(status),
    );
    expect(results.sort()).toEqual([200, '409 USER_IDENTIFIER_TAKEN']);
    expect(await state(fx)).toMatchObject({ live: 4, used: 4, tokens: 1 });
    expect(await status(create(fx, 'owner', { phone: '+84 912 345 678' }))).toBe(
      '409 USER_IDENTIFIER_TAKEN',
    );
  });
});

describe('rollback and isolation', () => {
  it.each([
    ['audit user.created', 'user.created'],
    ['audit activation link', 'user.activation_link_created'],
    ['audit user_role.assigned', 'user_role.assigned'],
    ['activation token', undefined],
  ])('a failure in %s leaves no effect', async (_name, failOn) => {
    const fx = await fixture();
    const before = await state(fx);
    writer.failOn = failOn;
    tokenFault.on = failOn === undefined;
    const email = `rb-${uuidv7().slice(-8)}@spa.vn`;
    await expect(create(fx, 'owner', { email })).rejects.toThrow();
    expect(await state(fx)).toEqual(before);
    const left = await withTenant(fx.tenantId, (tx) =>
      tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM users WHERE email = ${email}`),
    );
    expect(left.rows[0]!.n).toBe(0);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("another tenant's branch and role are 404 and leave both tenants untouched", async () => {
    const [a, b] = [await fixture(), await fixture()];
    const [beforeA, beforeB] = [await state(a), await state(b)];
    expect(
      await status(create(a, 'owner', { assignments: [{ branchId: b.b1, roleId: a.sys.sale }] })),
    ).toBe('404 NOT_FOUND');
    expect(
      await status(create(a, 'owner', { assignments: [{ branchId: a.b1, roleId: b.sys.sale }] })),
    ).toBe('404 NOT_FOUND');
    expect(await status(service.create(a.actor('owner'), input(b)))).toBe('404 NOT_FOUND');
    expect([await state(a), await state(b)]).toEqual([beforeA, beforeB]);
  });
});
