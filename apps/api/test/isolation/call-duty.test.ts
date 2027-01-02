// call_duty as the runtime roles see it (S36-05a, migration 0153; CLAUDE.md invariant 1). Tenant-isolated
// under FORCE RLS; spa_app switches a staff member's duty on and moves its end only; the other roles
// have nothing.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import {
  onFreshConnection,
  onGatewayConnection,
  onRelayConnection,
  type Query,
  sqlState,
} from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const DENIED = '42501';
const FIRST = '2027-01-02T12:00:00.000Z';
const LATER = '2027-01-02T20:00:00.000Z';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const insertDuty = (tenantId: string, userId: string, onUntil = FIRST): SQL =>
  sql`INSERT INTO call_duty (tenant_id, user_id, on_until)
    VALUES (${tenantId}, ${userId}, ${onUntil}::timestamptz)`;
const rowsOf = async (tenantId: string) =>
  (await asApp(tenantId, sql`SELECT * FROM call_duty ORDER BY created_at`)).rows;

/** A tenant with two staff users; nobody on duty yet. */
async function staffTenant(name = 'Spa duty') {
  const tenantId = await createTestTenant(name);
  const t = { tenantId, staffId: uuidv7(), otherStaffId: uuidv7() };
  await asApp(
    tenantId,
    sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${t.staffId}, ${tenantId}, 'Nhan vien', 'staff@spa.vn'),
        (${t.otherStaffId}, ${tenantId}, 'Nhan vien 2', 'staff2@spa.vn')`,
  );
  return t;
}
type Ids = Awaited<ReturnType<typeof staffTenant>>;

/** A tenant with one staff member on duty. */
async function onDuty(name?: string) {
  const t = await staffTenant(name);
  await asApp(t.tenantId, insertDuty(t.tenantId, t.staffId));
  return t;
}

afterAll(closeDatabase);

describe('call_duty: tenant isolation', () => {
  it("A sees only its own rows; a select or update aimed at B's row reaches nothing", async () => {
    const [a, b] = [await onDuty('Spa A'), await onDuty('Spa B')];
    const beforeB = await rowsOf(b.tenantId);
    expect(beforeB).toHaveLength(1);
    expect((await rowsOf(a.tenantId)).map((r) => r.user_id)).toEqual([a.staffId]);
    const read = sql`SELECT 1 FROM call_duty WHERE user_id = ${b.staffId}`;
    expect((await asApp(a.tenantId, read)).rows).toEqual([]);
    const update = sql`UPDATE call_duty SET on_until = now() WHERE user_id = ${b.staffId}`;
    expect((await asApp(a.tenantId, update)).rowCount).toBe(0);
    expect(await rowsOf(b.tenantId)).toEqual(beforeB);
  });

  it("A cannot write a row for B (42501) nor name B's user (23503)", async () => {
    const [a, b] = [await staffTenant('Spa A'), await staffTenant('Spa B')];
    expect(await sqlState(asApp(a.tenantId, insertDuty(b.tenantId, b.staffId)))).toBe(DENIED);
    expect(await sqlState(asApp(a.tenantId, insertDuty(a.tenantId, b.staffId)))).toBe('23503');
    expect(await rowsOf(a.tenantId)).toEqual([]);
    expect(await rowsOf(b.tenantId)).toEqual([]);
  });

  it('fails closed on a fresh connection without app.tenant_id (42704)', async () => {
    await onDuty();
    expect(await sqlState(onFreshConnection((q) => q('SELECT 1 FROM call_duty')))).toBe('42704');
  });
});

describe('call_duty: grants', () => {
  it.each([
    ['DELETE', () => sql`DELETE FROM call_duty`],
    ['UPDATE user_id', (t: Ids) => sql`UPDATE call_duty SET user_id = ${t.otherStaffId}`],
    ['UPDATE created_at', () => sql`UPDATE call_duty SET created_at = now()`],
  ])('spa_app cannot %s (42501); rows unchanged', async (_what, statement) => {
    const t = await onDuty();
    const before = await rowsOf(t.tenantId);
    expect(await sqlState(asApp(t.tenantId, statement(t)))).toBe(DENIED);
    expect(await rowsOf(t.tenantId)).toEqual(before);
  });

  it('spa_platform, spa_gateway and spa_relay cannot read it, even with a tenant set (42501)', async () => {
    const t = await onDuty();
    // The tenant is set first: without it the RLS policy may fail the plan (42704) before the
    // privilege check.
    const read = async (q: Query) => {
      await q(`SELECT set_config('app.tenant_id', $1, false)`, [t.tenantId]);
      return q('SELECT 1 FROM call_duty');
    };
    expect(await sqlState(onGatewayConnection(read))).toBe(DENIED);
    expect(await sqlState(onRelayConnection(read))).toBe(DENIED);
    expect(
      await sqlState(
        withPlatformTenant(t.tenantId, (tx) => tx.execute(sql`SELECT 1 FROM call_duty`)),
      ),
    ).toBe(DENIED);
  });
});

describe('call_duty: switching on again', () => {
  it('upserts one row per staff member with the new end', async () => {
    const t = await staffTenant();
    const end = async () =>
      (
        await asApp(
          t.tenantId,
          sql`SELECT user_id, on_until = ${LATER}::timestamptz AS later FROM call_duty`,
        )
      ).rows;
    const upsert = (onUntil: string) =>
      asApp(
        t.tenantId,
        sql`${insertDuty(t.tenantId, t.staffId, onUntil)}
          ON CONFLICT (tenant_id, user_id)
          DO UPDATE SET on_until = EXCLUDED.on_until, updated_at = now()`,
      );
    await upsert(FIRST);
    expect(await end()).toEqual([{ user_id: t.staffId, later: false }]);
    await upsert(LATER);
    expect(await end()).toEqual([{ user_id: t.staffId, later: true }]);
  });
});
