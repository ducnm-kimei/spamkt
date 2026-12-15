import * as shared from '@spamkt/shared';
import { and, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { CUSTOMER_PHONE_RESOURCE } from '../../src/modules/chat/inbox.repository.js';
import {
  CUSTOMER_RESOURCE,
  customerAccessOf,
  customerScopeWhere,
  notMerged,
  phoneFullOf,
  type CustomerAccess,
} from '../../src/modules/customer/customer-scope.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { createTestTenant } from '../support/tenant-fixture.js';

let tenant: string;
const [B, C, sale, kB, kC, assigned, merged] = Array.from({ length: 7 }, () => uuidv7()) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];
const scope = (patch: Partial<shared.Scope>): shared.Scope =>
  verifiedScope({ all: false, branchIds: [], assigned: false, own: false, ...patch });
const access = (view: shared.Scope, branchFilter?: string[]): CustomerAccess => ({
  userId: sale,
  view,
  phone: undefined,
  branchFilter,
});
const idsIn = (tenantId: string, a: CustomerAccess) =>
  withTenant(tenantId, async (tx) =>
    (
      await tx
        .select({ id: schema.customers.id })
        .from(schema.customers)
        .where(and(notMerged, customerScopeWhere(a)))
    )
      .map((r) => r.id)
      .sort(),
  );
const ids = (a: CustomerAccess) => idsIn(tenant, a);
/** A bookable service at `branchIds` (appointments_service_fk needs branch_services). */
async function serviceAt(tx: Tx, tenantId: string, branchIds: readonly string[]) {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
    VALUES (${id}, ${tenantId}, ${`Treatment ${id}`}, 30, 0)`);
  await tx
    .insert(schema.branchServices)
    .values(branchIds.map((branchId) => ({ tenantId, branchId, serviceId: id })));
  return id;
}
/** An appointment of `status` (cancelled: no performer needed) for `customerId` at `branchId`. */
const appointmentAt = (
  tx: Tx,
  t: { tenantId: string; service: string; createdBy: string },
  customerId: string,
  branchId: string,
  status = 'cancelled',
) =>
  tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      starts_at, ends_at, blocked_until, status, source, created_by)
    VALUES (${uuidv7()}, ${t.tenantId}, ${customerId}, ${branchId}, ${t.service},
      now() + interval '1 day', now() + interval '1 day 30 minutes',
      now() + interval '1 day 30 minutes', ${status}, 'staff', ${t.createdBy})`);
const conversationOn = (
  tx: Tx,
  tenantId: string,
  account: { id: string; branchId: string },
  customerId: string | null,
  thread: 'user' | 'group' = 'user',
) =>
  tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at)
    VALUES (${uuidv7()}, ${tenantId}, ${account.branchId}, ${account.id}, ${customerId},
      ${thread}, ${`thr-${uuidv7()}`}, 'new', now(), now())`);
async function accountAt(tx: Tx, tenantId: string, branchId: string, createdBy: string) {
  const made = await createChannelAccount(
    tx,
    { tenantId, branchId, kind: 'zalo_personal', createdBy },
    10,
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return { id: made.id, branchId };
}
beforeAll(async () => {
  tenant = await createTestTenant();
  await withTenant(tenant, async (tx) => {
    await tx
      .insert(schema.branches)
      .values([B, C].map((id) => ({ id, tenantId: tenant, name: id })));
    await tx.insert(schema.users).values({
      id: sale,
      tenantId: tenant,
      fullName: 'Sale',
      email: `${sale}@spa.vn`,
      status: 'active',
    });
    await tx.insert(schema.customers).values(
      [kB, kC, assigned, merged].map((id) => ({
        id,
        tenantId: tenant,
        source: 'manual' as const,
      })),
    );
    await tx.execute(
      sql`UPDATE customers SET merged_into_id = ${kB}, merged_at = now() WHERE id = ${merged}`,
    );
    await tx.execute(
      sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES (${tenant}, ${assigned}, ${sale}, 'technician')`,
    );
    // ADR 0003 M6: branch membership comes from appointments and conversations, not the primary
    // branch: kB has a cancelled appointment at B, kC one at C.
    const service = await serviceAt(tx, tenant, [B, C]);
    const t = { tenantId: tenant, service, createdBy: sale };
    await appointmentAt(tx, t, kB, B);
    await appointmentAt(tx, t, kC, C);
  });
});
afterAll(closeDatabase);
/** One entry per EXPLAIN node reading `relation`: whether it sits under an InitPlan. */
function readsOf(plan: unknown, relation: string, underInit = false): boolean[] {
  if (Array.isArray(plan)) return plan.flatMap((p) => readsOf(p, relation, underInit));
  if (plan === null || typeof plan !== 'object') return [];
  const node = plan as Record<string, unknown>;
  const init = underInit || node['Parent Relationship'] === 'InitPlan';
  return [
    ...(node['Relation Name'] === relation ? [init] : []),
    ...Object.values(node).flatMap((v) => readsOf(v, relation, init)),
  ];
}
describe('customer scope', () => {
  it('keeps every shared enum identical to the database enum', () => {
    for (const key of [
      'CUSTOMER_SOURCES',
      'CUSTOMER_TIERS',
      'CUSTOMER_STAGES',
      'CUSTOMER_GENDERS',
      'CUSTOMER_TAG_COLORS',
      'CUSTOMER_ASSIGNEE_KINDS',
    ] as const)
      expect(shared[key]).toEqual(schema[key]);
  });
  it('all, branch membership, any assignment kind and branch intersection', async () => {
    expect(await ids(access(scope({ all: true })))).toEqual([kB, kC, assigned].sort());
    expect(await ids(access(scope({ branchIds: [B] })))).toEqual([kB]);
    expect(await ids(access(scope({ assigned: true })))).toEqual([assigned]);
    expect(await ids(access(scope({ branchIds: [B] }), [C]))).toEqual([]);
  });
  it('fails closed on malformed scopes and branch UUIDs', async () => {
    for (const view of [
      { all: true },
      { all: false, branchIds: ['bad'], assigned: false, own: false },
    ]) {
      expect(await ids(access(view as shared.Scope))).toEqual([]);
    }
    expect(await ids(access(scope({ all: true }), ['bad']))).toEqual([]);
  });
  it('returns 403 PERMISSION_DENIED without customer.view', () => {
    try {
      customerAccessOf({ isOwner: false, permissions: {} }, sale);
      throw new Error('EXPECTED_DENIAL');
    } catch (error) {
      expect(error).toBeInstanceOf(AppException);
      expect(error).toMatchObject({ code: 'PERMISSION_DENIED' });
      if (error instanceof AppException) expect(error.getStatus()).toBe(403);
    }
  });
  it('has no full phone permission when absent, and phone scope ignores the UI filter', async () => {
    await withTenant(tenant, async (tx) => {
      const a = access(scope({ all: true }), [B]);
      const none = await tx.select({ full: phoneFullOf(a) }).from(schema.customers);
      expect(none.every((r) => r.full === false)).toBe(true);
      const all = await tx
        .select({ full: phoneFullOf({ ...a, phone: scope({ all: true }) }) })
        .from(schema.customers);
      expect(all.every((r) => r.full === true)).toBe(true);
    });
  });
  it('RLS hides the entire fixture from another tenant', async () => {
    const other = await createTestTenant();
    expect(
      await withTenant(other, (tx) =>
        tx
          .select()
          .from(schema.customers)
          .where(customerScopeWhere(access(scope({ all: true })))),
      ),
    ).toEqual([]);
  });
  it('the inbox full-phone flag uses this very customer scope (S3-10b)', () => {
    expect(CUSTOMER_PHONE_RESOURCE).toBe(CUSTOMER_RESOURCE);
  });
  it('reads the branch account list as an InitPlan, never as a join side (S11-10)', async () => {
    const where = customerScopeWhere(access(scope({ branchIds: [B] })));
    const plan = await withTenant(tenant, async (tx) => {
      const query = tx
        .select({ id: schema.customers.id })
        .from(schema.customers)
        .where(and(notMerged, where));
      const { rows } = await tx.execute<{ 'QUERY PLAN': unknown }>(
        sql`EXPLAIN (FORMAT JSON) ${query.getSQL()}`,
      );
      return rows[0]!['QUERY PLAN'];
    });
    const reads = readsOf(plan, 'channel_account_branches');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(Boolean), JSON.stringify(plan)).toBe(true);
  });
});

// S15-06b, ADR 0003 M6: customer ∈ branch iff an appointment (any status) at the branch on the
// customer or a profile merged into it, or a 1-1 conversation on a Zalo account listed for the
// branch (channel_account_branches).
describe('M6 membership', () => {
  let m6: string;
  let other: string;
  const [b, c, user, otherUser] = Array.from({ length: 4 }, () => uuidv7()) as [
    string,
    string,
    string,
    string,
  ];
  const k = {
    cancelled: uuidv7(),
    kept: uuidv7(),
    mergedOne: uuidv7(),
    linked: uuidv7(),
    unlinked: uuidv7(),
    groupOnly: uuidv7(),
    noTie: uuidv7(),
    atC: uuidv7(),
    assigned: uuidv7(),
  };
  const foreign = uuidv7();
  let accountC: { id: string; branchId: string };
  let removable: { id: string; branchId: string };
  const view = (patch: Partial<shared.Scope>, branchFilter?: string[]): CustomerAccess => ({
    userId: user,
    view: scope(patch),
    phone: undefined,
    branchFilter,
  });
  beforeAll(async () => {
    m6 = await createTestTenant();
    other = await createTestTenant();
    await withTenant(m6, async (tx) => {
      await tx.insert(schema.branches).values([b, c].map((id) => ({ id, tenantId: m6, name: id })));
      await tx.insert(schema.users).values({
        id: user,
        tenantId: m6,
        fullName: 'Sale',
        email: `${user}@spa.vn`,
        status: 'active',
      });
      // noTie has no appointment and no conversation: a customer of no branch.
      await tx.insert(schema.customers).values(
        Object.values(k).map((id) => ({
          id,
          tenantId: m6,
          source: 'manual' as const,
        })),
      );
      const service = await serviceAt(tx, m6, [b, c]);
      const t = { tenantId: m6, service, createdBy: user };
      await appointmentAt(tx, t, k.cancelled, b, 'cancelled');
      await appointmentAt(tx, t, k.mergedOne, b);
      await tx.execute(sql`UPDATE customers SET merged_into_id = ${k.kept}, merged_at = now(),
        version = version + 1 WHERE id = ${k.mergedOne}`);
      await appointmentAt(tx, t, k.atC, c);
      // Two accounts created at C; each also listed for B (M4: the list, not the creating branch).
      accountC = await accountAt(tx, m6, c, user);
      removable = await accountAt(tx, m6, c, user);
      for (const account of [accountC, removable])
        await tx.execute(sql`INSERT INTO channel_account_branches
            (tenant_id, channel_account_id, branch_id, created_by)
          VALUES (${m6}, ${account.id}, ${b}, ${user})`);
      await conversationOn(tx, m6, accountC, k.linked);
      await conversationOn(tx, m6, removable, k.unlinked);
      // groupOnly's only tie to B is a group thread on B's account: a group thread carries no
      // customer (conversations_customer_matches_thread), so it never makes anyone a member.
      await conversationOn(tx, m6, accountC, null, 'group');
      await tx.execute(
        sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES (${m6}, ${k.assigned}, ${user}, 'sale')`,
      );
    });
    // Another tenant: a customer with an appointment at a branch of its own (branch ids are
    // globally unique, so B's id cannot be reused there).
    await withTenant(other, async (tx) => {
      const ob = uuidv7();
      await tx.insert(schema.branches).values({ id: ob, tenantId: other, name: 'B' });
      await tx.insert(schema.users).values({
        id: otherUser,
        tenantId: other,
        fullName: 'Other',
        email: `${otherUser}@spa.vn`,
        status: 'active',
      });
      await tx
        .insert(schema.customers)
        .values({ id: foreign, tenantId: other, source: 'manual' as const });
      const service = await serviceAt(tx, other, [ob]);
      await appointmentAt(tx, { tenantId: other, service, createdBy: otherUser }, foreign, ob);
    });
  });

  it('includes a customer with a cancelled appointment at the branch', async () => {
    expect(await idsIn(m6, view({ branchIds: [b] }))).toContain(k.cancelled);
  });
  it('an appointment on a profile merged into K makes K a member; the merged one stays hidden', async () => {
    const seen = await idsIn(m6, view({ branchIds: [b] }));
    expect(seen).toContain(k.kept);
    expect(seen).not.toContain(k.mergedOne);
  });
  it('includes a 1-1 conversation on an account created at C and listed for B', async () => {
    expect(await idsIn(m6, view({ branchIds: [b] }))).toContain(k.linked);
  });
  it('removing the account link excludes the customer on the next query', async () => {
    expect(await idsIn(m6, view({ branchIds: [b] }))).toContain(k.unlinked);
    await withTenant(m6, (tx) =>
      tx.execute(sql`DELETE FROM channel_account_branches
        WHERE channel_account_id = ${removable.id} AND branch_id = ${b}`),
    );
    expect(await idsIn(m6, view({ branchIds: [b] }))).not.toContain(k.unlinked);
  });
  it('excludes group threads only and a customer of no branch', async () => {
    const seen = await idsIn(m6, view({ branchIds: [b] }));
    expect(seen).not.toContain(k.groupOnly);
    expect(seen).not.toContain(k.noTie);
  });
  it("excludes an appointment at C only and another tenant's customer", async () => {
    const seen = await idsIn(m6, view({ branchIds: [b] }));
    expect(seen).not.toContain(k.atC);
    expect(seen).not.toContain(foreign);
    expect(await idsIn(other, view({ branchIds: [b] }))).toEqual([]);
  });
  it('exact membership of B; `assigned` only; the UI filter [C] keeps C members only', async () => {
    expect(await idsIn(m6, view({ branchIds: [b] }))).toEqual(
      [k.cancelled, k.kept, k.linked].sort(),
    );
    expect(await idsIn(m6, view({ assigned: true }))).toEqual([k.assigned]);
    // C members: the appointment at C, and the 1-1 threads on both accounts, still listed for
    // their creating branch C (only removable's link to B was removed above).
    expect(await idsIn(m6, view({ all: true }, [c]))).toEqual([k.atC, k.linked, k.unlinked].sort());
    expect(await idsIn(m6, view({ assigned: true }, [c]))).toEqual([]);
  });
});
