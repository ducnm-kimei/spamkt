// S16-06b: creating a performer must share the users-first schedule lock (decision 40).
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { branches, userBranchRoles, users } from '../../src/db/schema/index.js';
import { lockPerformer } from '../../src/modules/booking/staff-skills.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { lockStaff } from '../../src/modules/shift/shift.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

it('waits for a non-performer staff lock before creating the performer row', async () => {
  const tenant = await createTestTenant();
  const branchId = uuid();
  const userId = uuid();
  await withTenant(tenant, async (tx) => {
    const roles = await seedSystemRoles(tx, tenant);
    await tx.insert(branches).values({ id: branchId, tenantId: tenant, name: 'Lock order' });
    await tx.insert(users).values({
      id: userId,
      tenantId: tenant,
      fullName: 'Branch staff',
      email: `${userId}@test.vn`,
      status: 'active',
    });
    await tx.insert(userBranchRoles).values({
      tenantId: tenant,
      userId,
      roleId: roles.manager,
      branchId,
    });
    expect((await tx.execute(sql`SELECT user_id FROM branch_performers`)).rows).toEqual([]);
  });

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let locked!: (pid: number) => void;
  const acquired = new Promise<number>((resolve) => (locked = resolve));
  const holding = withTenant(tenant, async (tx) => {
    await lockStaff(tx, [userId]);
    locked((await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid);
    await gate;
  });
  let insertion: Promise<Awaited<ReturnType<typeof lockPerformer>>> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const holderPid = await Promise.race([
      acquired,
      holding.then(() => {
        throw new Error('Staff transaction ended before acquiring its lock');
      }),
    ]);
    let started!: (pid: number) => void;
    const entered = new Promise<number>((resolve) => (started = resolve));
    insertion = withTenant(tenant, async (tx) => {
      started(
        (await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid,
      );
      return lockPerformer(tx, branchId, userId);
    });
    const inserterPid = await Promise.race([
      entered,
      insertion.then(() => {
        throw new Error('Performer creation completed while the staff lock was held');
      }),
    ]);
    const result = await Promise.race([
      insertion.then(() => 'created' as const),
      new Promise<'pending'>((resolve) => {
        timer = setTimeout(() => resolve('pending'), 300);
      }),
    ]);
    expect(result).toBe('pending');
    const blocking = await withTenant(tenant, (tx) =>
      tx.execute<{ blocked: boolean }>(sql`SELECT
        ${holderPid}::int = ANY(pg_blocking_pids(${inserterPid}::int)) AS blocked`),
    );
    expect(blocking.rows).toEqual([{ blocked: true }]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    release();
    await holding;
    await insertion;
  }
  expect(await insertion).toEqual({ isDoctor: false, status: 'active' });
  const saved = await withTenant(tenant, (tx) =>
    tx.execute(sql`SELECT user_id::text AS "userId" FROM branch_performers
      WHERE branch_id = ${branchId}::uuid AND user_id = ${userId}::uuid`),
  );
  expect(saved.rows).toEqual([{ userId }]);
}, 15_000);
