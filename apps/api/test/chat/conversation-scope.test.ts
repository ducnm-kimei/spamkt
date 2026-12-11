// S2-04: scoped inbox union, four permission cases, spa_app with RLS underneath.
import { type EffectivePermissions, type Scope } from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { PgDialect, QueryBuilder } from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  branches,
  conversations,
  customerIdentities,
  customers,
  users,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  type ConversationAccess,
  conversationAccessOf,
  conversationScopeWhere,
  findConversationInScope,
  listConversationIdsInScope,
  queueCovers,
  queueReachOf,
  unassignedUserThread,
} from '../../src/modules/chat/conversation-scope.js';
import { PERMISSION_DENIED } from '../../src/modules/rbac/permission.guard.js';
import { scopedNotFound } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const ids = {
  a: '',
  f: '',
  me: uuidv7(),
  other: uuidv7(),
  fUser: uuidv7(),
  b1: uuidv7(),
  b2: uuidv7(),
  fb: uuidv7(),
  ca1: uuidv7(),
  ca2: uuidv7(),
  fca: uuidv7(),
  k1: uuidv7(),
  k2: uuidv7(),
  k3: uuidv7(),
  k4: uuidv7(),
  k5: uuidv7(),
  g1: uuidv7(),
  f1: uuidv7(),
};
const ROWS = ['k1', 'k2', 'k3', 'k4', 'k5', 'g1'] as const;
type Row = (typeof ROWS)[number];
const customerIds = Object.fromEntries(
  (['k1', 'k2', 'k3', 'k4', 'k5', 'f1'] as const).map((key) => [key, uuidv7()]),
) as Record<Exclude<Row, 'g1'> | 'f1', string>;
const fAssignedCustomer = uuidv7();
const recent = new Date('2026-11-02T01:00:00Z');
const earlier = new Date('2026-11-01T01:00:00Z');

beforeAll(async () => {
  ids.a = await createTestTenant('Conversation scope A');
  ids.f = await createTestTenant('Conversation scope F');
  for (const foreign of [false, true]) {
    const tenantId = foreign ? ids.f : ids.a;
    await withTenant(tenantId, async (tx) => {
      await tx.insert(users).values(
        (foreign ? [ids.fUser] : [ids.me, ids.other]).map((id, i) => ({
          id,
          tenantId,
          fullName: `User ${i}`,
          email: `user${i}@spa.vn`,
          status: 'active' as const,
        })),
      );
      const accounts = foreign
        ? ([[ids.fb, ids.fca]] as const)
        : ([
            [ids.b1, ids.ca1],
            [ids.b2, ids.ca2],
          ] as const);
      for (const [branchId, accountId] of accounts) {
        await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
        expect(
          await createChannelAccount(
            tx,
            {
              id: accountId,
              tenantId,
              branchId,
              kind: 'zalo_personal',
              createdBy: foreign ? ids.fUser : ids.me,
            },
            1,
          ),
        ).toEqual({ ok: true, id: accountId });
      }
      const rows = foreign ? (['f1'] as const) : ROWS;
      for (const key of rows) {
        const branchId = foreign ? ids.fb : key === 'k4' || key === 'k5' ? ids.b2 : ids.b1;
        const channelAccountId = foreign ? ids.fca : branchId === ids.b1 ? ids.ca1 : ids.ca2;
        const customerId = key === 'g1' ? null : customerIds[key];
        if (customerId !== null) {
          await tx.insert(customers).values({
            id: customerId,
            tenantId,
            primaryBranchId: branchId,
            source: 'zalo',
          });
          await tx.insert(customerIdentities).values({
            tenantId,
            customerId,
            channelAccountId,
            kind: 'zalo_uid',
            value: key,
          });
        }
        await tx.insert(conversations).values({
          id: ids[key],
          tenantId,
          branchId,
          channelAccountId,
          customerId,
          threadType: key === 'g1' ? 'group' : 'user',
          threadId: key,
          statusAt: earlier,
          lastMessageAt: key === 'k3' || key === 'k4' ? recent : earlier,
        });
      }
    });
  }
  await asOwnerTenant(ids.a, async (client) => {
    for (const [key, userId, kind] of [
      ['k1', ids.me, 'sale'],
      ['k2', ids.other, 'sale'],
      // Non-Sale assignees still see their customer, but leave the Sale queue open.
      ['k3', ids.other, 'technician'],
      ['k4', ids.other, 'doctor'],
      ['k5', ids.me, 'sale'],
      ['k5', ids.other, 'technician'],
    ] as const) {
      await client.query(
        'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
        [ids.a, customerIds[key], userId, kind],
      );
    }
  });
  // F's assignee belongs to another customer; f1 itself remains unassigned.
  await withTenant(ids.f, (tx) =>
    tx.insert(customers).values({
      id: fAssignedCustomer,
      tenantId: ids.f,
      primaryBranchId: ids.fb,
      source: 'manual',
    }),
  );
  await asOwnerTenant(ids.f, (client) =>
    client.query(
      "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
      [ids.f, fAssignedCustomer, ids.fUser],
    ),
  );
});

const scope = (parts: {
  all?: boolean;
  branches?: string[];
  assigned?: boolean;
  own?: boolean;
}): Scope => ({
  all: parts.all ?? false,
  branchIds: [...(parts.branches ?? [])].sort(),
  assigned: parts.assigned ?? false,
  own: parts.own ?? false,
});
const all = scope({ all: true });
const assigned = scope({ assigned: true });
const access = (
  view?: Scope,
  queue?: Scope,
  branchFilter?: string[],
  userId = ids.me,
): ConversationAccess => ({ userId, view, queue, branchFilter });

async function detail(tenantId: string, a: ConversationAccess, id: string) {
  try {
    return (await withTenant(tenantId, (tx) => findConversationInScope(tx, a, id))).id;
  } catch (error) {
    expect(error).toBeInstanceOf(AppException);
    const miss = error as AppException;
    expect(miss.getStatus()).toBe(404);
    expect(miss.code).toBe('NOT_FOUND');
    expect(miss.getResponse()).toEqual(scopedNotFound().getResponse());
    return 'NOT_FOUND';
  }
}

describe('conversation scope visibility', () => {
  const cases: [string, () => ConversationAccess, Row[], boolean?][] = [
    ['Owner', () => access(all, all), [...ROWS]],
    [
      'Manager',
      () => access(scope({ branches: [ids.b1] }), scope({ branches: [ids.b1] })),
      ['k1', 'k2', 'k3', 'g1'],
    ],
    ['Sale', () => access(assigned, scope({ branches: [ids.b1] })), ['k1', 'k3', 'k5']],
    ['KTV', () => access(assigned), ['k1', 'k5']],
    [
      'technician/doctor assigned access includes customers without a Sale',
      () => access(assigned, undefined, undefined, ids.other),
      ['k2', 'k3', 'k4', 'k5'],
    ],
    [
      'technician unassigned tab includes own customer without a Sale',
      () => access(assigned, undefined, undefined, ids.other),
      ['k2', 'k3', 'k4', 'k5'],
      true,
    ],
    ['Doctor', () => access(all), [...ROWS]],
    [
      'Sale queue includes technician-only k3, excludes Sale-assigned k1/k2/k5',
      () => access(undefined, scope({ branches: [ids.b1] })),
      ['k3'],
    ],
    [
      'Sale queue includes technician-only k3 and doctor-only k4',
      () => access(undefined, all),
      ['k3', 'k4'],
    ],
    ['Sale filter B2', () => access(assigned, scope({ branches: [ids.b1] }), [ids.b2]), ['k5']],
    [
      'Manager unassigned tab',
      () => access(scope({ branches: [ids.b1] }), scope({ branches: [ids.b1] })),
      ['k1', 'k2', 'k3', 'g1'],
      true,
    ],
    ['Owner unassigned tab', () => access(all, all), [...ROWS], true],
    [
      'Sale unassigned tab',
      () => access(assigned, scope({ branches: [ids.b1] })),
      ['k1', 'k3', 'k5'],
      true,
    ],
    [
      'view branch without queue: unassigned tab',
      () => access(scope({ branches: [ids.b1] })),
      ['k1', 'k2', 'k3', 'g1'],
      true,
    ],
    [
      'unsorted scope',
      () => access({ ...scope({}), branchIds: [ids.b1, ids.b2].sort().reverse() }),
      [],
    ],
    ['all plus assigned malformed', () => access({ ...all, assigned: true }), []],
    ['malformed queue', () => access(undefined, { ...all, assigned: true }), []],
    [
      'unsupported queue assigned/own',
      () => access(undefined, scope({ assigned: true, own: true })),
      [],
    ],
    ['invalid user', () => access(all, all, undefined, 'not-a-uuid'), []],
    [
      'foreign assignee cannot assign A customer',
      () => access(assigned, undefined, undefined, ids.fUser),
      [],
    ],
  ];
  it.each(cases)('%s', async (_name, makeAccess, visible, unassignedOnly) => {
    const a = makeAccess();
    const expectedList = unassignedOnly
      ? visible.filter((key) => key === 'k3' || key === 'k4')
      : visible;
    const list = await withTenant(ids.a, (tx) =>
      listConversationIdsInScope(tx, a, { limit: 50, unassignedOnly }),
    );
    expect(list.sort()).toEqual(expectedList.map((key) => ids[key]).sort());
    // The tab is a list filter, not a change to the detail access union.
    for (const key of [...ROWS, 'f1'] as const) {
      expect(await detail(ids.a, a, ids[key]), key).toBe(
        key !== 'f1' && visible.includes(key) ? ids[key] : 'NOT_FOUND',
      );
    }
  });

  it('tenant F cannot see any A conversation, even with Owner access', async () => {
    const a = access(all, all, undefined, ids.fUser);
    for (const key of ROWS) expect(await detail(ids.f, a, ids[key])).toBe('NOT_FOUND');
    expect(await detail(ids.f, a, ids.f1)).toBe(ids.f1);
    expect(
      await withTenant(ids.f, (tx) => listConversationIdsInScope(tx, a, { limit: 50 })),
    ).toEqual([ids.f1]);
  });

  it('invalid detail id returns the identical 404 without querying', async () => {
    await withTenant(ids.a, async (tx) => {
      await tx.execute(sql`SAVEPOINT malformed_id`);
      await tx.execute(sql`SELECT 1/0`).catch(() => undefined);
      await expect(findConversationInScope(tx, access(all), 'not-a-uuid')).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      try {
        await findConversationInScope(tx, access(all), 'not-a-uuid');
      } catch (error) {
        expect(error).toBeInstanceOf(AppException);
        expect((error as AppException).getStatus()).toBe(404);
        expect((error as AppException).getResponse()).toEqual(scopedNotFound().getResponse());
      }
      await tx.execute(sql`ROLLBACK TO SAVEPOINT malformed_id`);
    });
  });

  it('orders by timestamp DESC then id DESC and applies limit', async () => {
    const tied = [ids.k3, ids.k4].sort().reverse();
    const expected = [
      ...tied,
      ...(['k1', 'k2', 'k5', 'g1'] as const)
        .map((key) => ids[key])
        .sort()
        .reverse(),
    ];
    await withTenant(ids.a, async (tx) => {
      expect(await listConversationIdsInScope(tx, access(all), { limit: 50 })).toEqual(expected);
      expect(await listConversationIdsInScope(tx, access(all), { limit: 2 })).toEqual(tied);
      expect(await listConversationIdsInScope(tx, access(all), { limit: 1 })).toEqual(
        tied.slice(0, 1),
      );
    });
  });

  it.each([0, 51, 1.5])('rejects limit %s before querying', async (limit) => {
    await withTenant(ids.a, async (tx) => {
      await tx.execute(sql`SAVEPOINT invalid_limit`);
      await tx.execute(sql`SELECT 1/0`).catch(() => undefined);
      await expect(listConversationIdsInScope(tx, access(all), { limit })).rejects.toBeInstanceOf(
        RangeError,
      );
      await tx.execute(sql`ROLLBACK TO SAVEPOINT invalid_limit`);
    });
  });
});

describe('conversation access and SQL shape (pure)', () => {
  it('requires at least one chat permission, independently of other grants', () => {
    const effective: EffectivePermissions = {
      isOwner: false,
      permissions: { 'customer.view': all },
    };
    try {
      conversationAccessOf(effective, ids.me);
      expect.fail('missing permissions must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AppException);
      expect((error as AppException).getStatus()).toBe(403);
      expect((error as AppException).code).toBe(PERMISSION_DENIED);
    }
  });

  it.each(['view', 'queue', 'both'] as const)('verifies and freezes %s scopes', (kind) => {
    const a = conversationAccessOf(
      {
        isOwner: false,
        permissions: {
          ...(kind !== 'queue' ? { 'chat.view': assigned } : {}),
          ...(kind !== 'view' ? { 'chat.queue': all } : {}),
        },
      },
      ids.me,
      [ids.b1],
    );
    expect(a.view === undefined).toBe(kind === 'queue');
    expect(a.queue === undefined).toBe(kind === 'view');
    expect(a.branchFilter).toEqual([ids.b1]);
    for (const s of [a.view, a.queue]) {
      if (s === undefined) continue;
      expect(Object.isFrozen(s)).toBe(true);
      expect(Object.isFrozen(s.branchIds)).toBe(true);
      expect(() => (s.branchIds as string[]).push(uuidv7())).toThrow(TypeError);
    }
  });

  it('parenthesizes the union under other filters and binds values; correlated columns stay qualified', () => {
    const dialect = new PgDialect();
    const a = access(assigned, scope({ branches: [ids.b1] }), [ids.b2]);
    const predicate = conversationScopeWhere(a);
    const query = dialect.sqlToQuery(predicate);
    const queueQuery = dialect.sqlToQuery(unassignedUserThread);
    expect(queueQuery.sql).toMatch(/a\.kind = \$\d+/);
    expect(queueQuery.params).toContain('sale');
    expect(query.sql.startsWith('(') && query.sql.endsWith(')')).toBe(true);
    expect(query.sql).toContain(' OR ');
    for (const id of [ids.me, ids.b1, ids.b2]) {
      expect(query.sql).not.toContain(id);
      expect(query.params).toContain(id);
    }
    expect(query.params.filter((p) => p === ids.b2)).toHaveLength(2);
    const where = and(eq(conversations.id, ids.k1), predicate)!;
    const select = new QueryBuilder()
      .select({ id: conversations.id })
      .from(conversations)
      .where(where)
      .toSQL();
    expect(select.sql).toContain(' from "conversations" where ');
    const filtered = dialect.sqlToQuery(where);
    expect(filtered.sql).toMatch(/^\("conversations"\."id" = \$1 and \(/);
    for (const column of ['tenant_id', 'customer_id']) {
      expect(query.sql).toContain(`a.${column} = "conversations"."${column}"`);
      expect(select.sql).toContain(`a.${column} = "conversations"."${column}"`);
      expect(dialect.sqlToQuery(unassignedUserThread).sql).toContain(
        `a.${column} = "conversations"."${column}"`,
      );
    }
  });
});

// S3-06a; permissions.md §7.1 items 2c, 2d: the queue reach of a sender is chat.queue united with
// the all/branch part of chat.view, never assigned/own.
describe('queueReachOf / queueCovers (pure)', () => {
  const [B, C] = [uuidv7(), uuidv7()].sort() as [string, string];
  const eff = (permissions: EffectivePermissions['permissions']): EffectivePermissions => ({
    isOwner: false,
    permissions,
  });
  const reach = (parts: { all?: boolean; branches?: string[] }) => scope(parts);

  it.each([
    [
      'Sale template (chat.queue branch [B], chat.view assigned)',
      { 'chat.queue': scope({ branches: [B] }), 'chat.view': assigned },
      reach({ branches: [B] }),
    ],
    [
      'Manager (chat.view branch [B], chat.queue branch [B])',
      { 'chat.view': scope({ branches: [B] }), 'chat.queue': scope({ branches: [B] }) },
      reach({ branches: [B] }),
    ],
    ['Owner (chat.view all, chat.queue all)', { 'chat.view': all, 'chat.queue': all }, all],
    ['technician (chat.view assigned, no queue)', { 'chat.view': assigned }, undefined],
    ['custom chat.view all without chat.queue', { 'chat.view': all }, all],
    [
      'chat.queue [C] + chat.view branch [B, C] + assigned: sorted, distinct',
      {
        'chat.queue': scope({ branches: [C] }),
        'chat.view': scope({ branches: [C, B], assigned: true }),
      },
      reach({ branches: [B, C] }),
    ],
    [
      'chat.queue all + chat.view branch [B]',
      { 'chat.queue': all, 'chat.view': scope({ branches: [B] }) },
      all,
    ],
    ['no chat permission at all', { 'customer.view': all }, undefined],
    [
      'chat.view assigned + own only',
      { 'chat.view': scope({ assigned: true, own: true }) },
      undefined,
    ],
  ] as const)('%s', (_name, permissions, expected) => {
    const got = queueReachOf(eff(permissions as EffectivePermissions['permissions']));
    expect(got).toEqual(expected);
    if (got === undefined) return;
    expect(got.assigned).toBe(false);
    expect(got.own).toBe(false);
    // verifiedScope: frozen, so the predicate uses it without parsing again.
    expect(Object.isFrozen(got)).toBe(true);
    expect(Object.isFrozen(got.branchIds)).toBe(true);
  });

  // S15-04a (ADR 0003 M4): a thread belongs to every branch of its Zalo account's branch list.
  it.each([
    ['no reach', undefined, [B], false],
    ['no branch in the list, branch reach', reach({ branches: [B] }), [], false],
    ['no branch in the list, all', all, [], true],
    ['all', all, [B], true],
    ['one of the account branches in the set', reach({ branches: [B] }), [C, B], true],
    ['no account branch in the set', reach({ branches: [B] }), [C], false],
    ['upper-case id of a branch in the set', reach({ branches: [B] }), [B.toUpperCase()], true],
  ] as const)('queueCovers: %s', (_name, s, branchIds, expected) => {
    expect(queueCovers(s, branchIds)).toBe(expected);
  });
});
