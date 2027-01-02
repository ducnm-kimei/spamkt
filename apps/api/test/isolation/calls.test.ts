// calls as the runtime roles see it (S36-01a, migration 0152; CLAUDE.md invariant 1). Tenant-isolated
// under FORCE RLS; spa_app inserts a call and moves its state only; the other roles have nothing.
// Grants of the system roles: test/db/call-answer-grant.test.sql; branch scope: test/call.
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
const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));

/** A tenant with two branches, a staff user and a customer; no call yet. */
async function callTenant(name = 'Spa call') {
  const tenantId = await createTestTenant(name);
  const ids = {
    tenantId,
    branchId: uuidv7(),
    otherBranchId: uuidv7(),
    staffId: uuidv7(),
    customerId: uuidv7(),
    otherCustomerId: uuidv7(),
  };
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${ids.branchId}, ${tenantId}, 'CS1'), (${ids.otherBranchId}, ${tenantId}, 'CS2')`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${ids.staffId}, ${tenantId}, 'Nhan vien', 'staff@spa.vn')`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${ids.customerId}, ${tenantId}, 'manual'),
        (${ids.otherCustomerId}, ${tenantId}, 'manual')`);
  });
  return ids;
}
type Ids = Awaited<ReturnType<typeof callTenant>>;

interface CallValues {
  id: string;
  tenantId: string;
  branchId: string;
  customerId: string;
  direction: string;
  status: string;
  staffUserId: string | null;
}
const insertCall = (t: Ids, over: Partial<CallValues> = {}): SQL => {
  const v: CallValues = {
    id: uuidv7(),
    tenantId: t.tenantId,
    branchId: t.branchId,
    customerId: t.customerId,
    direction: 'inbound',
    status: 'ringing',
    staffUserId: null,
    ...over,
  };
  return sql`INSERT INTO calls (id, tenant_id, branch_id, customer_id, direction, status, staff_user_id)
    VALUES (${v.id}, ${v.tenantId}, ${v.branchId}, ${v.customerId}, ${v.direction}, ${v.status},
      ${v.staffUserId})`;
};
/** A tenant with one ringing inbound call. */
async function ringing(name?: string) {
  const t = await callTenant(name);
  const callId = uuidv7();
  await asApp(t.tenantId, insertCall(t, { id: callId }));
  return { ...t, callId };
}
const rowsOf = async (tenantId: string) =>
  (await asApp(tenantId, sql`SELECT * FROM calls ORDER BY id`)).rows;

afterAll(closeDatabase);

describe('calls: tenant isolation', () => {
  it("A sees only its own calls; a select or update aimed at B's id reaches nothing", async () => {
    const [a, b] = [await ringing('Spa A'), await ringing('Spa B')];
    const beforeB = await rowsOf(b.tenantId);
    expect((await rowsOf(a.tenantId)).map((r) => r.id)).toEqual([a.callId]);
    expect(
      (await asApp(a.tenantId, sql`SELECT id FROM calls WHERE id = ${b.callId}`)).rows,
    ).toEqual([]);
    const update = sql`UPDATE calls SET status = 'missed', ended_at = now() WHERE id = ${b.callId}`;
    expect((await asApp(a.tenantId, update)).rowCount).toBe(0);
    expect(await rowsOf(b.tenantId)).toEqual(beforeB);
  });

  it("A cannot write a row for B (42501) nor name B's branch, customer or staff (23503)", async () => {
    const [a, b] = [await callTenant('Spa A'), await callTenant('Spa B')];
    const forB = insertCall(b);
    expect(await sqlState(asApp(a.tenantId, forB))).toBe(DENIED);
    for (const over of [
      { branchId: b.branchId },
      { customerId: b.customerId },
      { staffUserId: b.staffId },
    ]) {
      expect(await sqlState(asApp(a.tenantId, insertCall(a, over))), Object.keys(over)[0]).toBe(
        '23503',
      );
    }
    expect(await rowsOf(a.tenantId)).toEqual([]);
    expect(await rowsOf(b.tenantId)).toEqual([]);
  });

  it('fails closed on a fresh connection without app.tenant_id (42704)', async () => {
    await ringing();
    expect(await sqlState(onFreshConnection((q) => q('SELECT 1 FROM calls')))).toBe('42704');
  });
});

describe('calls: grants', () => {
  it.each([
    ['DELETE', () => sql`DELETE FROM calls`],
    ['TRUNCATE', () => sql`TRUNCATE calls`],
    ['UPDATE branch_id', (t: Ids) => sql`UPDATE calls SET branch_id = ${t.otherBranchId}`],
    ['UPDATE customer_id', (t: Ids) => sql`UPDATE calls SET customer_id = ${t.otherCustomerId}`],
    [
      'INSERT created_at',
      (t: Ids) => sql`INSERT INTO calls (id, tenant_id, branch_id, customer_id, direction, status,
          created_at)
        VALUES (${uuidv7()}, ${t.tenantId}, ${t.branchId}, ${t.otherCustomerId}, 'inbound',
          'ringing', now())`,
    ],
  ])('spa_app cannot %s (42501); rows unchanged', async (_what, statement) => {
    const t = await ringing();
    const before = await rowsOf(t.tenantId);
    expect(await sqlState(asApp(t.tenantId, statement(t)))).toBe(DENIED);
    expect(await rowsOf(t.tenantId)).toEqual(before);
  });

  it('spa_platform, spa_gateway and spa_relay cannot read calls, even with a tenant set (42501)', async () => {
    const t = await ringing();
    // The tenant is set first: without it the RLS policy may fail the plan (42704) before the
    // privilege check.
    const read = async (q: Query) => {
      await q(`SELECT set_config('app.tenant_id', $1, false)`, [t.tenantId]);
      return q('SELECT 1 FROM calls');
    };
    expect(await sqlState(onGatewayConnection(read))).toBe(DENIED);
    expect(await sqlState(onRelayConnection(read))).toBe(DENIED);
    expect(
      await sqlState(withPlatformTenant(t.tenantId, (tx) => tx.execute(sql`SELECT 1 FROM calls`))),
    ).toBe(DENIED);
  });
});

describe('calls: state', () => {
  it('allows one open call per customer, and a new one once the first is closed', async () => {
    const t = await ringing();
    for (const status of ['waiting', 'ringing']) {
      expect(await sqlState(asApp(t.tenantId, insertCall(t, { status }))), status).toBe('23505');
    }
    // Another customer is not affected.
    await asApp(t.tenantId, insertCall(t, { customerId: t.otherCustomerId }));
    await asApp(
      t.tenantId,
      sql`UPDATE calls SET status = 'missed', ended_at = now() WHERE id = ${t.callId}`,
    );
    await asApp(t.tenantId, insertCall(t));
    expect(await rowsOf(t.tenantId)).toHaveLength(3);
  });

  it.each([
    ['an unknown status', (t: Ids) => insertCall(t, { status: 'busy' })],
    ['an unknown direction', (t: Ids) => insertCall(t, { direction: 'internal' })],
    ['an outbound call without staff', (t: Ids) => insertCall(t, { direction: 'outbound' })],
  ])('refuses %s (23514)', async (_what, statement) => {
    const t = await callTenant();
    expect(await sqlState(asApp(t.tenantId, statement(t)))).toBe('23514');
  });

  it.each([
    ['active without staff', () => sql`UPDATE calls SET status = 'active', answered_at = now()`],
    [
      'active without answered_at',
      (t: Ids) => sql`UPDATE calls SET status = 'active', staff_user_id = ${t.staffId}`,
    ],
    [
      'ended without ended_at',
      (t: Ids) => sql`UPDATE calls SET status = 'ended', staff_user_id = ${t.staffId},
        answered_at = now()`,
    ],
    ['ringing with ended_at', () => sql`UPDATE calls SET ended_at = now()`],
  ])('refuses %s (23514)', async (_what, statement) => {
    const t = await ringing();
    const before = await rowsOf(t.tenantId);
    expect(await sqlState(asApp(t.tenantId, statement(t)))).toBe('23514');
    expect(await rowsOf(t.tenantId)).toEqual(before);
  });

  it('spa_app sets and clears ringing_at (migration 0153)', async () => {
    const t = await ringing();
    const ringingAt = async () => (await rowsOf(t.tenantId))[0]?.ringing_at;
    expect(await ringingAt()).toBeNull();
    await asApp(t.tenantId, sql`UPDATE calls SET ringing_at = now() WHERE id = ${t.callId}`);
    expect(await ringingAt()).not.toBeNull();
    await asApp(t.tenantId, sql`UPDATE calls SET ringing_at = NULL WHERE id = ${t.callId}`);
    expect(await ringingAt()).toBeNull();
    await asApp(
      t.tenantId,
      sql`INSERT INTO calls (id, tenant_id, branch_id, customer_id, direction, status, ringing_at)
        VALUES (${uuidv7()}, ${t.tenantId}, ${t.branchId}, ${t.otherCustomerId}, 'inbound',
          'ringing', now())`,
    );
    expect(await rowsOf(t.tenantId)).toHaveLength(2);
  });

  it('accepts a callback both pending (ended_at null) and closed (ended_at set)', async () => {
    const t = await ringing();
    const callback = async (endedAt: SQL) => {
      const result = await asApp(
        t.tenantId,
        sql`UPDATE calls SET status = 'callback', ended_at = ${endedAt} WHERE id = ${t.callId}`,
      );
      expect(result.rowCount).toBe(1);
      return (await rowsOf(t.tenantId))[0];
    };
    expect(await callback(sql`NULL`)).toMatchObject({ status: 'callback', ended_at: null });
    const closed = await callback(sql`now()`);
    expect(closed?.status).toBe('callback');
    expect(closed?.ended_at).not.toBeNull();
  });

  it('is answered once: the second answer finds no ringing call; then it ends', async () => {
    const t = await ringing();
    const answer = () =>
      asApp(
        t.tenantId,
        sql`UPDATE calls SET status = 'active', staff_user_id = ${t.staffId}, answered_at = now(),
          updated_at = now() WHERE id = ${t.callId} AND status = 'ringing'`,
      );
    expect((await answer()).rowCount).toBe(1);
    expect((await answer()).rowCount).toBe(0);
    const end = sql`UPDATE calls SET status = 'ended', ended_at = now(), updated_at = now()
      WHERE id = ${t.callId} AND status = 'active'`;
    expect((await asApp(t.tenantId, end)).rowCount).toBe(1);
  });
});
