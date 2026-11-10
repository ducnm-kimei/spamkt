import * as shared from '@spamkt/shared';
import { and, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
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
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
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
const ids = (a: CustomerAccess) =>
  withTenant(tenant, async (tx) =>
    (
      await tx
        .select({ id: schema.customers.id })
        .from(schema.customers)
        .where(and(notMerged, customerScopeWhere(a)))
    )
      .map((r) => r.id)
      .sort(),
  );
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
        primaryBranchId: id === kB || id === merged ? B : C,
        source: 'manual' as const,
      })),
    );
    await tx.execute(
      sql`UPDATE customers SET merged_into_id = ${kB}, merged_at = now() WHERE id = ${merged}`,
    );
    await tx.execute(
      sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES (${tenant}, ${assigned}, ${sale}, 'technician')`,
    );
  });
});
afterAll(closeDatabase);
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
  it('all, primary branch, any assignment kind and branch intersection', async () => {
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
});
