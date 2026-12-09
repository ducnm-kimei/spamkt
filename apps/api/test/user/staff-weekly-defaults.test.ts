// Default weekly schedules on staff assignment (S16-04, decision C2), through the real services
// as spa_app under RLS. Legacy branches get no rows; existing schedules survive role changes.
import { staffCreateRequestSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { branches, plans, userBranchRoles, users } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import type { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionChanges } from '../../src/modules/rbac/permission-change.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { StaffAssignmentService } from '../../src/modules/user/staff-assignment.service.js';
import { StaffCreateService } from '../../src/modules/user/staff-create.service.js';
import { closeDatabase, withPlatform, withTenant } from '../../src/platform/db/index.js';
import { createBareTenant, insertSubscription } from '../support/bare-tenant-fixture.js';

afterAll(closeDatabase);

class FlakyAudit extends AuditWriter {
  failOn: string | undefined;
  override async record(...args: Parameters<AuditWriter['record']>) {
    if (args[1].action === this.failOn) throw new Error('audit failure');
    return super.record(...args);
  }
}
const writer = new FlakyAudit();
const invalidate = vi.fn(async () => true);
const changes = new PermissionChanges({ invalidate } as unknown as PermissionCache, writer, {
  warn: () => undefined,
});
const creation = new StaffCreateService(writer, changes);
const assignments = new StaffAssignmentService(changes);
beforeEach(() => {
  writer.failOn = undefined;
  invalidate.mockClear();
});

const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );

async function fixture() {
  const tenantId = await createBareTenant('Spa staff weekly defaults');
  const [b1, b2, b3] = [uuidv7(), uuidv7(), uuidv7()];
  const ids = { owner: uuidv7(), mgr: uuidv7(), sale: uuidv7() };
  const planId = uuidv7();
  await withPlatform((tx) =>
    tx.insert(plans).values({
      id: planId,
      code: `swd_${planId.slice(-12)}`,
      name: 'P',
      maxBranches: 9,
      maxUsers: 99,
    }),
  );
  await insertSubscription(tenantId, { planId, branchQuota: 9, userQuota: 50 });
  const sys = await withTenant(tenantId, async (tx) => {
    const s = await seedSystemRoles(tx, tenantId);
    await tx.insert(branches).values([
      { id: b1, tenantId, name: 'CS1' },
      { id: b2, tenantId, name: 'CS2' },
      { id: b3, tenantId, name: 'CS3' },
    ]);
    await tx.insert(users).values(
      Object.entries(ids).map(([k, id]) => ({
        id,
        tenantId,
        fullName: k,
        email: `${k}-${id.slice(-8)}@spa.vn`,
        status: 'active' as const,
      })),
    );
    await tx.insert(userBranchRoles).values([
      { tenantId, userId: ids.owner, branchId: null, roleId: s.owner },
      { tenantId, userId: ids.mgr, branchId: b1, roleId: s.manager },
      { tenantId, userId: ids.sale, branchId: b1, roleId: s.sale },
    ]);
    await tx.execute(sql`UPDATE subscriptions SET used_users = 3`);
    await tx.execute(sql`SELECT public.branch_booking_defaults_apply(${b1}::uuid, false)`);
    await tx.execute(sql`SELECT public.branch_booking_defaults_apply(${b3}::uuid, false)`);
    await tx.execute(
      sql`DELETE FROM branch_opening_hours WHERE branch_id = ${b3}::uuid AND weekday = 7`,
    );
    return s;
  });
  const actor = (k: keyof typeof ids) => ({ tenantId, userId: ids[k] });
  return { tenantId, b1, b2, b3, ids, sys, actor };
}
type Fx = Awaited<ReturnType<typeof fixture>>;

const input = (fx: Fx, over: Record<string, unknown> = {}) =>
  staffCreateRequestSchema.parse({
    fullName: 'Nhan vien moi',
    email: `new-${uuidv7()}@spa.vn`,
    assignments: [{ branchId: fx.b1, roleId: fx.sys.sale }],
    ...over,
  });
const create = (fx: Fx, k: keyof Fx['ids'] = 'owner', over: Record<string, unknown> = {}) =>
  creation.create(fx.actor(k), input(fx, over));

type WeeklyRow = {
  branch: string;
  weekday: number;
  full: boolean | null;
};
const weekly = (tenantId: string, userId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<WeeklyRow>(sql`
      SELECT w.branch_id AS branch, w.weekday,
             w.template_id = (SELECT t.id FROM shift_templates t
                              WHERE t.branch_id = w.branch_id AND t.preset_key = 'full_day') AS full
        FROM staff_weekly_schedules w
       WHERE w.user_id = ${userId}::uuid
       ORDER BY w.branch_id, w.weekday`);
    return rows;
  });
const weeklyCount = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM staff_weekly_schedules`,
    );
    return rows[0]!.n;
  });
const week = (branch: string) =>
  [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ branch, weekday, full: true }));

describe('default weekly schedules for new assignments (S16-04)', () => {
  it('gives a newly created sale at b1 seven full-day rows', async () => {
    const fx = await fixture();
    const out = await create(fx);
    expect(await weekly(fx.tenantId, out.userId)).toEqual(week(fx.b1));
  });

  it('creates no weekly rows at a legacy branch without preset templates', async () => {
    const fx = await fixture();
    const out = await create(fx, 'owner', {
      assignments: [{ branchId: fx.b2, roleId: fx.sys.sale }],
    });
    expect(await weekly(fx.tenantId, out.userId)).toEqual([]);
  });

  it('a chain-wide replacement keeps b1, seeds b3 with Sunday off, and leaves legacy b2 empty', async () => {
    const fx = await fixture();
    const out = await create(fx);
    const before = await weekly(fx.tenantId, out.userId);
    expect(before).toEqual(week(fx.b1));
    await assignments.replace(fx.actor('owner'), out.userId, [
      { branchId: null, roleId: fx.sys.manager },
    ]);
    const rows = await weekly(fx.tenantId, out.userId);
    expect(rows).toHaveLength(14);
    expect(rows.filter((r) => r.branch === fx.b1)).toEqual(before);
    expect(rows.filter((r) => r.branch === fx.b3)).toEqual(
      week(fx.b3).map((r) => ({ ...r, full: r.weekday === 7 ? null : true })),
    );
    expect(rows.filter((r) => r.branch === fx.b2)).toEqual([]);
  });

  it('a role change at b1 preserves a manually cleared Monday and all seven existing rows', async () => {
    const fx = await fixture();
    const out = await create(fx);
    await withTenant(fx.tenantId, (tx) =>
      tx.execute(sql`UPDATE staff_weekly_schedules SET template_id = NULL
                     WHERE branch_id = ${fx.b1}::uuid AND user_id = ${out.userId}::uuid AND weekday = 1`),
    );
    const before = await weekly(fx.tenantId, out.userId);
    expect(before).toEqual(week(fx.b1).map((r) => ({ ...r, full: r.weekday === 1 ? null : true })));
    await assignments.replace(fx.actor('owner'), out.userId, [
      { branchId: fx.b1, roleId: fx.sys.technician },
    ]);
    expect(await weekly(fx.tenantId, out.userId)).toEqual(before);
  });

  it('assigning a role to a disabled user creates no weekly rows (same rule as new branches)', async () => {
    const fx = await fixture();
    const disabledId = uuidv7();
    await withTenant(fx.tenantId, (tx) =>
      tx.insert(users).values({
        id: disabledId,
        tenantId: fx.tenantId,
        fullName: 'khoa',
        email: `khoa-${disabledId.slice(-8)}@spa.vn`,
        status: 'disabled',
        disabledAt: new Date(),
      }),
    );
    await assignments.replace(fx.actor('owner'), disabledId, [
      { branchId: fx.b1, roleId: fx.sys.technician },
      { branchId: fx.b3, roleId: fx.sys.technician },
    ]);
    expect(await weekly(fx.tenantId, disabledId)).toEqual([]);
  });

  it('403 without user.manage leaves the tenant weekly row count unchanged', async () => {
    const fx = await fixture();
    const before = await weeklyCount(fx.tenantId);
    expect(await status(create(fx, 'sale'))).toBe('403 PERMISSION_DENIED');
    expect(await weeklyCount(fx.tenantId)).toBe(before);
  });

  it('404 for a manager assigning outside b1 leaves the tenant weekly row count unchanged', async () => {
    const fx = await fixture();
    const before = await weeklyCount(fx.tenantId);
    expect(
      await status(create(fx, 'mgr', { assignments: [{ branchId: fx.b3, roleId: fx.sys.sale }] })),
    ).toBe('404 NOT_FOUND');
    expect(await weeklyCount(fx.tenantId)).toBe(before);
  });

  it('a user_role.assigned audit failure rolls back the new weekly rows and user', async () => {
    const fx = await fixture();
    const before = await weeklyCount(fx.tenantId);
    const email = `rollback-${uuidv7()}@spa.vn`;
    writer.failOn = 'user_role.assigned';
    await expect(create(fx, 'owner', { email })).rejects.toThrow('audit failure');
    expect(await weeklyCount(fx.tenantId)).toBe(before);
    const left = await withTenant(fx.tenantId, (tx) =>
      tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM users WHERE email = ${email}`),
    );
    expect(left.rows[0]!.n).toBe(0);
  });

  it('404 for another tenant branch leaves both counts unchanged and its weekly rows invisible', async () => {
    const [a, f] = [await fixture(), await fixture()];
    const out = await create(a);
    expect(await weekly(a.tenantId, out.userId)).toEqual(week(a.b1));
    const before = [await weeklyCount(a.tenantId), await weeklyCount(f.tenantId)];
    expect(
      await status(create(f, 'owner', { assignments: [{ branchId: a.b1, roleId: f.sys.sale }] })),
    ).toBe('404 NOT_FOUND');
    expect([await weeklyCount(a.tenantId), await weeklyCount(f.tenantId)]).toEqual(before);
    expect(await weekly(f.tenantId, out.userId)).toEqual([]);
    const seen = await withTenant(f.tenantId, (tx) =>
      tx.execute(
        sql`SELECT user_id FROM staff_weekly_schedules WHERE tenant_id = ${a.tenantId}::uuid`,
      ),
    );
    expect(seen.rows).toEqual([]);
  });
});
