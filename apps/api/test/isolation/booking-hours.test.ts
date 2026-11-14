// S4-02a2, migration 0053: branch_opening_hours, branch_closures and branch_booking_settings under
// real spa_app grants and FORCE RLS, and the no_overlap trigger across two connections.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branchBookingSettings,
  branchClosures,
  branchOpeningHours,
  branches,
} from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { onFreshConnection, sqlState } from '../support/db.js';

const TABLES = ['branch_opening_hours', 'branch_closures', 'branch_booking_settings'] as const;
type Table = (typeof TABLES)[number];

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));

async function fixture() {
  const tenantId = await createTestTenant('Booking hours');
  const branchId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx.insert(branchBookingSettings).values({ tenantId, branchId });
    await tx
      .insert(branchOpeningHours)
      .values({ tenantId, branchId, weekday: 1, opensAt: '10:00', closesAt: '12:00' });
    await tx.insert(branchClosures).values({ tenantId, branchId, closedOn: '2026-12-01' });
  });
  return { tenantId, branchId };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const count = async (tenantId: string, table: Table, ownerTenant: string) => {
  const result = await asApp(
    tenantId,
    sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE tenant_id = ${ownerTenant}`,
  );
  return (result.rows[0] as { n: number }).n;
};

// One new row per table for tenant `f`, whatever the current context.
const inserts = (f: Fixture): Record<Table, SQL> => ({
  branch_opening_hours: sql`INSERT INTO branch_opening_hours
    (tenant_id,branch_id,weekday,opens_at,closes_at)
    VALUES (${f.tenantId},${f.branchId},2,'10:00','12:00')`,
  branch_closures: sql`INSERT INTO branch_closures (id,tenant_id,branch_id,closed_on)
    VALUES (${uuidv7()},${f.tenantId},${f.branchId},'2026-12-02')`,
  branch_booking_settings: sql`INSERT INTO branch_booking_settings (tenant_id,branch_id)
    VALUES (${f.tenantId},${f.branchId})`,
});

afterAll(closeDatabase);

describe('branch opening hours, closures and booking settings as spa_app', () => {
  it('rows of tenant A are visible in A and hidden from tenant B, in every table', async () => {
    const a = await fixture();
    const b = await fixture();
    for (const table of TABLES) {
      expect(await count(a.tenantId, table, a.tenantId), table).toBe(1);
      expect(await count(b.tenantId, table, a.tenantId), table).toBe(0);
    }
  });

  it('tenant B updates or deletes no row of tenant A', async () => {
    const a = await fixture();
    const b = await fixture();
    const writes = [
      sql`UPDATE branch_opening_hours SET closes_at = '11:00' WHERE tenant_id = ${a.tenantId}`,
      sql`UPDATE branch_closures SET reason = 'x' WHERE tenant_id = ${a.tenantId}`,
      sql`UPDATE branch_booking_settings SET min_lead_minutes = 0 WHERE tenant_id = ${a.tenantId}`,
      sql`DELETE FROM branch_opening_hours WHERE tenant_id = ${a.tenantId}`,
      sql`DELETE FROM branch_closures WHERE tenant_id = ${a.tenantId}`,
    ];
    for (const write of writes) expect((await asApp(b.tenantId, write)).rowCount).toBe(0);
    for (const table of TABLES) expect(await count(a.tenantId, table, a.tenantId), table).toBe(1);
  });

  it.each(TABLES)('rejects an INSERT into %s for another tenant', async (table) => {
    const a = await fixture();
    const b = await fixture();
    // branch_opening_hours: the BEFORE trigger runs ahead of the policy WITH CHECK and cannot see
    // tenant A's settings row under tenant B (P0002); the other tables: the policy (42501).
    const expected = table === 'branch_opening_hours' ? 'P0002' : '42501';
    expect(await sqlState(asApp(b.tenantId, inserts(a)[table]))).toBe(expected);
  });

  it('cannot DELETE from branch_booking_settings (42501)', async () => {
    const a = await fixture();
    const remove = sql`DELETE FROM branch_booking_settings`;
    expect(await sqlState(asApp(a.tenantId, remove))).toBe('42501');
    expect(await count(a.tenantId, 'branch_booking_settings', a.tenantId)).toBe(1);
  });

  it.each(['branch_opening_hours', 'branch_closures'] as const)(
    'can DELETE from %s',
    async (table) => {
      const a = await fixture();
      const removed = await asApp(a.tenantId, sql`DELETE FROM ${sql.identifier(table)}`);
      expect(removed.rowCount).toBe(1);
      expect(await count(a.tenantId, table, a.tenantId)).toBe(0);
    },
  );

  it.each([
    [
      'branch_booking_settings.auto_approve',
      sql`UPDATE branch_booking_settings SET auto_approve = false`,
    ],
    [
      'branch_booking_settings.branch_id',
      sql`UPDATE branch_booking_settings SET branch_id = branch_id`,
    ],
    ['branch_opening_hours.opens_at', sql`UPDATE branch_opening_hours SET opens_at = opens_at`],
    ['branch_opening_hours.weekday', sql`UPDATE branch_opening_hours SET weekday = weekday`],
    ['branch_closures.closed_on', sql`UPDATE branch_closures SET closed_on = closed_on`],
  ] as const)('cannot UPDATE %s (no column grant)', async (_column, statement) => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
  });

  it('updates the granted columns', async () => {
    const a = await fixture();
    const updates = [
      sql`UPDATE branch_opening_hours SET closes_at = '13:00', updated_at = now()`,
      sql`UPDATE branch_closures SET reason = 'Holiday', updated_at = now()`,
      sql`UPDATE branch_booking_settings SET min_lead_minutes = 0, max_advance_days = 30,
        slot_step_minutes = 30, updated_at = now()`,
    ];
    for (const update of updates) expect((await asApp(a.tenantId, update)).rowCount).toBe(1);
  });

  it('refuses auto_approve = true on INSERT (CHECK, 23514)', async () => {
    const a = await fixture();
    const branchId = uuidv7();
    await withTenant(a.tenantId, (tx) =>
      tx.insert(branches).values({ id: branchId, tenantId: a.tenantId, name: 'Branch 2' }),
    );
    const on = sql`INSERT INTO branch_booking_settings (tenant_id,branch_id,auto_approve)
      VALUES (${a.tenantId},${branchId},true)`;
    expect(await sqlState(asApp(a.tenantId, on))).toBe('23514');
  });

  it.each(TABLES)(
    'fails without tenant context on %s (fresh spa_app connection)',
    async (table) => {
      // 42704: unrecognized configuration parameter "app.tenant_id".
      const state = sqlState(onFreshConnection((q) => q(`SELECT count(*) FROM ${table}`)));
      expect(await state).toBe('42704');
    },
  );

  it('two concurrent connections inserting overlapping ranges: exactly one succeeds', async () => {
    const a = await fixture();
    const attempt = (opensAt: string, closesAt: string) =>
      onFreshConnection(async (q) => {
        await q('BEGIN');
        try {
          await q(`SELECT set_config('app.tenant_id', $1, true)`, [a.tenantId]);
          await q(
            `INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at)
              VALUES ($1,$2,3,$3,$4)`,
            [a.tenantId, a.branchId, opensAt, closesAt],
          );
          // Hold the transaction open so the other insert runs while this row is uncommitted.
          await q('SELECT pg_sleep(0.3)');
          await q('COMMIT');
        } catch (error) {
          await q('ROLLBACK');
          throw error;
        }
      });
    const results = await Promise.allSettled([
      attempt('09:00', '12:00'),
      attempt('11:00', '14:00'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(await sqlState(Promise.reject(rejected?.reason))).toBe('23P01');
    const rows = await asApp(
      a.tenantId,
      sql`SELECT opens_at FROM branch_opening_hours WHERE weekday = 3`,
    );
    expect(rows.rows).toHaveLength(1);
  });
});
