// S4-02b, migration 0054: branch_performers and staff_skills under real spa_app grants and FORCE
// RLS, and the doctor-only triggers under two real concurrent connections.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branchPerformers,
  branches,
  services,
  staffSkills,
  users,
} from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { onFreshConnection, sqlState, type Query } from '../support/db.js';

const TABLES = ['branch_performers', 'staff_skills'] as const;
type Table = (typeof TABLES)[number];
const RACE_TIMEOUT_MS = 20_000;
const LOWER_DOCTOR = `UPDATE branch_performers SET is_doctor = false
  WHERE tenant_id = $1 AND user_id = $2`;

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));

// One branch; a doctor holding a doctor-only service, a staff member holding a plain one.
async function fixture() {
  const tenantId = await createTestTenant('Booking skills');
  const branchId = uuidv7();
  const doctorId = uuidv7();
  const staffId = uuidv7();
  const doctorService = uuidv7();
  const plainService = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx.insert(users).values([
      { id: doctorId, tenantId, fullName: 'Doctor', email: 'doctor@spa.vn' },
      { id: staffId, tenantId, fullName: 'Staff', email: 'staff@spa.vn' },
    ]);
    await tx.insert(services).values([
      { id: doctorService, tenantId, name: 'Laser', durationMinutes: 60, requiresDoctor: true },
      { id: plainService, tenantId, name: 'Massage', durationMinutes: 60 },
    ]);
    await tx.insert(branchPerformers).values([
      { tenantId, branchId, userId: doctorId, isDoctor: true },
      { tenantId, branchId, userId: staffId },
    ]);
    await tx.insert(staffSkills).values([
      { tenantId, branchId, userId: doctorId, serviceId: doctorService },
      { tenantId, branchId, userId: staffId, serviceId: plainService },
    ]);
  });
  return { tenantId, branchId, doctorId, staffId, doctorService, plainService };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const count = async (tenantId: string, table: Table, ownerTenant: string) => {
  const result = await asApp(
    tenantId,
    sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE tenant_id = ${ownerTenant}`,
  );
  return (result.rows[0] as { n: number }).n;
};

const unqualified = async (tenantId: string) => {
  const result = await asApp(
    tenantId,
    sql`SELECT count(*)::int AS n FROM staff_skills k
      JOIN services s ON s.tenant_id = k.tenant_id AND s.id = k.service_id
      JOIN branch_performers p ON p.tenant_id = k.tenant_id AND p.branch_id = k.branch_id
        AND p.user_id = k.user_id
      WHERE s.requires_doctor AND NOT p.is_doctor`,
  );
  return (result.rows[0] as { n: number }).n;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One transaction on a fresh spa_app connection; `onBegin` sees its backend pid. */
const inTransaction = (
  tenantId: string,
  steps: (q: Query) => Promise<void>,
  onBegin: (pid: number) => void = () => undefined,
) =>
  onFreshConnection(async (q) => {
    await q('BEGIN');
    try {
      const [row] = await q('SELECT pg_backend_pid() AS pid');
      onBegin((row as { pid: number }).pid);
      await q(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      // A missed lock must fail the test, never hang it.
      await q(`SET LOCAL lock_timeout = '5s'`);
      await steps(q);
      await q('COMMIT');
    } catch (error) {
      await q('ROLLBACK');
      throw error;
    }
  });

/**
 * `first` runs on connection A and stays uncommitted; `second` then runs on connection B and must
 * wait on a row lock (pg_stat_activity: wait_event_type 'Lock') until A commits. Returns B's
 * outcome.
 */
async function race(
  tenantId: string,
  first: (q: Query) => Promise<unknown>,
  second: string,
  params: unknown[],
) {
  let secondPid: number | undefined;
  let secondSettled = false;
  let outcome: Promise<void> | undefined;
  await inTransaction(tenantId, async (qa) => {
    await first(qa);
    outcome = inTransaction(
      tenantId,
      async (qb) => {
        await qb(second, params);
      },
      (pid) => (secondPid = pid),
    ).finally(() => (secondSettled = true));
    outcome.catch(() => undefined);
    let blocked = false;
    for (let i = 0; i < 100 && !blocked && !secondSettled; i += 1) {
      await sleep(30);
      if (secondPid === undefined) continue;
      const [row] = await qa(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [
        secondPid,
      ]);
      blocked = (row as { wait_event_type: string | null } | undefined)?.wait_event_type === 'Lock';
    }
    expect(secondSettled, 'B finished before A committed').toBe(false);
    expect(blocked, 'B never waited on a lock').toBe(true);
  });
  return outcome!;
}

afterAll(closeDatabase);

describe('branch performers and staff skills as spa_app', () => {
  it('rows of tenant A are visible in A and hidden from tenant B, in both tables', async () => {
    const a = await fixture();
    const b = await fixture();
    for (const table of TABLES) {
      expect(await count(a.tenantId, table, a.tenantId), table).toBe(2);
      expect(await count(b.tenantId, table, a.tenantId), table).toBe(0);
    }
  });

  it('tenant B updates or deletes no row of tenant A', async () => {
    const a = await fixture();
    const b = await fixture();
    const write = sql`UPDATE branch_performers SET status = 'inactive'
      WHERE tenant_id = ${a.tenantId}`;
    expect((await asApp(b.tenantId, write)).rowCount).toBe(0);
    const remove = sql`DELETE FROM staff_skills WHERE tenant_id = ${a.tenantId}`;
    expect((await asApp(b.tenantId, remove)).rowCount).toBe(0);
    expect(await count(a.tenantId, 'staff_skills', a.tenantId)).toBe(2);
  });

  it('rejects an INSERT for another tenant (42501)', async () => {
    const a = await fixture();
    const b = await fixture();
    const statements = [
      sql`INSERT INTO branch_performers (tenant_id,branch_id,user_id)
        VALUES (${a.tenantId},${a.branchId},${uuidv7()})`,
      sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id)
        VALUES (${a.tenantId},${a.branchId},${a.doctorId},${a.plainService})`,
    ];
    for (const statement of statements) {
      expect(await sqlState(asApp(b.tenantId, statement))).toBe('42501');
    }
  });

  it('cannot DELETE from branch_performers (42501; set inactive instead)', async () => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, sql`DELETE FROM branch_performers`))).toBe('42501');
    expect(await count(a.tenantId, 'branch_performers', a.tenantId)).toBe(2);
  });

  it.each([
    ['staff_skills.service_id', sql`UPDATE staff_skills SET service_id = service_id`],
    ['staff_skills.updated_at', sql`UPDATE staff_skills SET updated_at = now()`],
    ['branch_performers.user_id', sql`UPDATE branch_performers SET user_id = user_id`],
    ['branch_performers.branch_id', sql`UPDATE branch_performers SET branch_id = branch_id`],
    ['branch_performers.tenant_id', sql`UPDATE branch_performers SET tenant_id = tenant_id`],
  ] as const)('cannot UPDATE %s (no grant)', async (_column, statement) => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
  });

  it('updates the granted columns and deletes skills', async () => {
    const a = await fixture();
    const update = sql`UPDATE branch_performers SET is_doctor = true, status = 'inactive',
      updated_at = now() WHERE user_id = ${a.staffId}`;
    expect((await asApp(a.tenantId, update)).rowCount).toBe(1);
    expect((await asApp(a.tenantId, sql`DELETE FROM staff_skills`)).rowCount).toBe(2);
  });

  it('refuses an unqualified skill and the flag changes that would allow one', async () => {
    const a = await fixture();
    const statements = [
      sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id)
        VALUES (${a.tenantId},${a.branchId},${a.staffId},${a.doctorService})`,
      sql`UPDATE branch_performers SET is_doctor = false WHERE user_id = ${a.doctorId}`,
      sql`UPDATE services SET requires_doctor = true WHERE id = ${a.plainService}`,
    ];
    for (const statement of statements) {
      expect(await sqlState(asApp(a.tenantId, statement))).toBe('23514');
    }
    expect(await unqualified(a.tenantId)).toBe(0);
  });

  it('rejects a performer or service of another tenant (composite FK, 23503)', async () => {
    const a = await fixture();
    const b = await fixture();
    const statements = [
      sql`INSERT INTO branch_performers (tenant_id,branch_id,user_id)
        VALUES (${b.tenantId},${b.branchId},${a.staffId})`,
      sql`INSERT INTO branch_performers (tenant_id,branch_id,user_id)
        VALUES (${b.tenantId},${a.branchId},${b.staffId})`,
      sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id)
        VALUES (${b.tenantId},${b.branchId},${b.staffId},${a.plainService})`,
      sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id)
        VALUES (${b.tenantId},${b.branchId},${a.staffId},${b.plainService})`,
    ];
    for (const statement of statements) {
      expect(await sqlState(asApp(b.tenantId, statement))).toBe('23503');
    }
  });

  it.each(TABLES)(
    'fails without tenant context on %s (fresh spa_app connection)',
    async (table) => {
      // 42704: unrecognized configuration parameter "app.tenant_id".
      const state = sqlState(onFreshConnection((q) => q(`SELECT count(*) FROM ${table}`)));
      expect(await state).toBe('42704');
    },
  );

  it.each(TABLES)('cannot TRUNCATE %s (42501)', async (table) => {
    const a = await fixture();
    const truncate = sql`TRUNCATE ${sql.identifier(table)}`;
    expect(await sqlState(asApp(a.tenantId, truncate))).toBe('42501');
  });

  describe('two real connections', () => {
    const addSkill = (f: Fixture, userId: string, serviceId: string) => (q: Query) =>
      q(`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES ($1,$2,$3,$4)`, [
        f.tenantId,
        f.branchId,
        userId,
        serviceId,
      ]);

    it(
      'lowering is_doctor waits for an uncommitted doctor-only skill, then fails (23514)',
      async () => {
        const a = await fixture();
        const extra = uuidv7();
        await withTenant(a.tenantId, (tx) =>
          tx.insert(services).values({
            id: extra,
            tenantId: a.tenantId,
            name: 'Peel',
            durationMinutes: 30,
            requiresDoctor: true,
          }),
        );
        // Drop the fixture's doctor-only skill: only the racing one can block the change.
        await asApp(a.tenantId, sql`DELETE FROM staff_skills WHERE user_id = ${a.doctorId}`);
        const lower = race(a.tenantId, addSkill(a, a.doctorId, extra), LOWER_DOCTOR, [
          a.tenantId,
          a.doctorId,
        ]);
        expect(await sqlState(lower)).toBe('23514');
        const kept = await asApp(
          a.tenantId,
          sql`SELECT is_doctor FROM branch_performers WHERE user_id = ${a.doctorId}`,
        );
        expect(kept.rows).toEqual([{ is_doctor: true }]);
        expect(await count(a.tenantId, 'staff_skills', a.tenantId)).toBe(2);
        expect(await unqualified(a.tenantId)).toBe(0);
      },
      RACE_TIMEOUT_MS,
    );

    it(
      'raising requires_doctor waits for an uncommitted non-doctor skill, then fails (23514)',
      async () => {
        const a = await fixture();
        const extra = uuidv7();
        await withTenant(a.tenantId, (tx) =>
          tx
            .insert(services)
            .values({ id: extra, tenantId: a.tenantId, name: 'Scrub', durationMinutes: 30 }),
        );
        const raise = race(
          a.tenantId,
          addSkill(a, a.staffId, extra),
          `UPDATE services SET requires_doctor = true WHERE id = $1`,
          [extra],
        );
        expect(await sqlState(raise)).toBe('23514');
        const kept = await asApp(
          a.tenantId,
          sql`SELECT requires_doctor FROM services WHERE id = ${extra}`,
        );
        expect(kept.rows).toEqual([{ requires_doctor: false }]);
        expect(await count(a.tenantId, 'staff_skills', a.tenantId)).toBe(3);
        expect(await unqualified(a.tenantId)).toBe(0);
      },
      RACE_TIMEOUT_MS,
    );

    it(
      'raising requires_doctor waits for an uncommitted is_doctor lowering, then fails (23514)',
      async () => {
        const a = await fixture();
        // The doctor also holds the plain service; lowering it alone is allowed.
        await asApp(a.tenantId, sql`DELETE FROM staff_skills WHERE user_id = ${a.doctorId}`);
        await asApp(
          a.tenantId,
          sql`INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id)
            VALUES (${a.tenantId},${a.branchId},${a.doctorId},${a.plainService})`,
        );
        // Make the staff member a doctor so only the racing lowering blocks the raise.
        await asApp(
          a.tenantId,
          sql`UPDATE branch_performers SET is_doctor = true WHERE user_id = ${a.staffId}`,
        );
        const raise = race(
          a.tenantId,
          (q) => q(LOWER_DOCTOR, [a.tenantId, a.doctorId]),
          `UPDATE services SET requires_doctor = true WHERE id = $1`,
          [a.plainService],
        );
        expect(await sqlState(raise)).toBe('23514');
        const kept = await asApp(
          a.tenantId,
          sql`SELECT requires_doctor FROM services WHERE id = ${a.plainService}`,
        );
        expect(kept.rows).toEqual([{ requires_doctor: false }]);
        expect(await unqualified(a.tenantId)).toBe(0);
      },
      RACE_TIMEOUT_MS,
    );
  });
});
