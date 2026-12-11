// Scope predicates (S1-08e) against real tenant data, as spa_app through withTenant (RLS on).
// The probe resource is user_branch_roles: branch_id is the branch column (NULL = chain-wide, so
// it also covers "records without a branch"), user_id the `own` column and created_by the
// `assigned` column. For every scope case, the four probes a repository uses (detail, list,
// count, update) must agree on exactly the expected rows; everything else is the same 404.
import { type Scope } from '@spamkt/shared';
import { count, eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { branches, roles, userBranchRoles as ubr, users } from '../../src/db/schema/index.js';
import {
  BRANCH_FILTER_MAX_IDS,
  foundInScope,
  parseBranchFilter,
  type ScopeAccess,
  type ScopedResource,
  scopedNotFound,
  scopedWhere,
  scopePredicate,
  verifiedScope,
} from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const RESOURCE: ScopedResource = {
  branchId: ubr.branchId,
  assignedTo: ubr.createdBy,
  ownedBy: ubr.userId,
};

// Tenant A: me, other; branches B1, B2, B3; one role; assignments
//   r1 other@B1, r2 other@B2 created by me (assigned to me), r3 me@B3 (own), r4 other@chain-wide,
//   r5 other@B3. Tenant F (foreign): one assignment f1 at its own branch FB.
const ids = {
  a: '',
  f: '',
  me: uuidv7(),
  other: uuidv7(),
  fUser: uuidv7(),
  b1: uuidv7(),
  b2: uuidv7(),
  b3: uuidv7(),
  fb: uuidv7(),
  role: uuidv7(),
  fRole: uuidv7(),
  r1: uuidv7(),
  r2: uuidv7(),
  r3: uuidv7(),
  r4: uuidv7(),
  r5: uuidv7(),
  f1: uuidv7(),
};
type Row = 'r1' | 'r2' | 'r3' | 'r4' | 'r5';
const ROWS: Row[] = ['r1', 'r2', 'r3', 'r4', 'r5'];

beforeAll(async () => {
  ids.a = await createTestTenant('Spa scope A');
  ids.f = await createTestTenant('Spa scope F');
  await withTenant(ids.a, async (tx) => {
    const tenantId = ids.a;
    await tx.insert(users).values([
      { id: ids.me, tenantId, fullName: 'Me', email: 'me@spa.vn', status: 'active' },
      { id: ids.other, tenantId, fullName: 'Other', email: 'other@spa.vn', status: 'active' },
    ]);
    await tx
      .insert(branches)
      .values(
        (['b1', 'b2', 'b3'] as const).map((b) => ({ id: ids[b], tenantId, name: `CS ${b}` })),
      );
    await tx.insert(roles).values({ id: ids.role, tenantId, name: 'Lễ tân' });
    const row = (id: string, userId: string, branchId: string | null, createdBy?: string) => ({
      id,
      tenantId,
      userId,
      branchId,
      roleId: ids.role,
      createdBy: createdBy ?? null,
    });
    await tx
      .insert(ubr)
      .values([
        row(ids.r1, ids.other, ids.b1),
        row(ids.r2, ids.other, ids.b2, ids.me),
        row(ids.r3, ids.me, ids.b3),
        row(ids.r4, ids.other, null),
        row(ids.r5, ids.other, ids.b3),
      ]);
  });
  await withTenant(ids.f, async (tx) => {
    const tenantId = ids.f;
    await tx
      .insert(users)
      .values({ id: ids.fUser, tenantId, fullName: 'F', email: 'f@spa.vn', status: 'active' });
    await tx.insert(branches).values({ id: ids.fb, tenantId, name: 'CS F' });
    await tx.insert(roles).values({ id: ids.fRole, tenantId, name: 'Sale' });
    await tx.insert(ubr).values({
      id: ids.f1,
      tenantId,
      userId: ids.fUser,
      branchId: ids.fb,
      roleId: ids.fRole,
      createdBy: ids.fUser,
    });
  });
});

/** A canonical Scope (branch ids sorted), from the parts named. */
const scope = (parts: { all?: boolean; branches?: string[]; assigned?: boolean; own?: boolean }) =>
  ({
    all: parts.all ?? false,
    branchIds: [...(parts.branches ?? [])].sort(),
    assigned: parts.assigned ?? false,
    own: parts.own ?? false,
  }) satisfies Scope;

const access = (s: unknown, branchFilter?: string[], userId = ids.me): ScopeAccess => ({
  userId,
  scope: s as Scope | undefined,
  branchFilter,
});

/** Runs a scoped probe; the scoped 404 becomes 'NOT_FOUND' (its body checked once more). */
async function probe(run: () => Promise<string>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AppException && error.getStatus() === 404) {
      expect(error.getResponse()).toEqual(scopedNotFound().getResponse());
      return 'NOT_FOUND';
    }
    throw error;
  }
}

/** Detail through foundInScope. */
const detail = (tenantId: string, a: ScopeAccess, id: string, r = RESOURCE) =>
  probe(() =>
    withTenant(tenantId, async (tx) => {
      const rows = await tx
        .select({ id: ubr.id })
        .from(ubr)
        .where(scopedWhere(r, a, eq(ubr.id, id)))
        .limit(1);
      return foundInScope(rows).id;
    }),
  );

/** Update through foundInScope (a no-op change; a miss throws, which rolls back). */
const update = (tenantId: string, a: ScopeAccess, id: string, r = RESOURCE) =>
  probe(() =>
    withTenant(tenantId, async (tx) => {
      const rows = await tx
        .update(ubr)
        .set({ updatedAt: sql`now()` })
        .where(scopedWhere(r, a, eq(ubr.id, id)))
        .returning({ id: ubr.id });
      return foundInScope(rows).id;
    }),
  );

/** List and count of tenant A's probe rows under `a` (resource filter: this test's role). */
const listAndCount = (a: ScopeAccess, r = RESOURCE) =>
  withTenant(ids.a, async (tx) => {
    const where = scopedWhere(r, a, eq(ubr.roleId, ids.role));
    const list = await tx.select({ id: ubr.id }).from(ubr).where(where);
    const [counted] = await tx.select({ n: count() }).from(ubr).where(where);
    return { list: list.map((row) => row.id).sort(), count: counted!.n };
  });

/** Asserts that detail, list, count and update all see exactly `visible` among r1..r5 and f1. */
async function expectVisible(a: ScopeAccess, visible: Row[], r = RESOURCE) {
  const expected = visible.map((row) => ids[row]).sort();
  const { list, count: n } = await listAndCount(a, r);
  expect(list).toEqual(expected);
  expect(n).toBe(expected.length);
  for (const row of ROWS) {
    const want = visible.includes(row) ? ids[row] : 'NOT_FOUND';
    expect(await detail(ids.a, a, ids[row], r), `detail ${row}`).toBe(want);
    expect(await update(ids.a, a, ids[row], r), `update ${row}`).toBe(want);
  }
  // Another tenant's record: the same 404, whatever the scope.
  expect(await detail(ids.a, a, ids.f1, r)).toBe('NOT_FOUND');
  expect(await update(ids.a, a, ids.f1, r)).toBe('NOT_FOUND');
}

describe('scope predicates: detail, list, count and update agree (spa_app, RLS on)', () => {
  const cases: [string, () => ScopeAccess, Row[]][] = [
    ['no grant (undefined scope)', () => access(undefined), []],
    ['all', () => access(scope({ all: true })), ['r1', 'r2', 'r3', 'r4', 'r5']],
    ['branch {B1}', () => access(scope({ branches: [ids.b1] })), ['r1']],
    ['branch {B1, B2}', () => access(scope({ branches: [ids.b1, ids.b2] })), ['r1', 'r2']],
    ['assigned', () => access(scope({ assigned: true })), ['r2']],
    ['own', () => access(scope({ own: true })), ['r3']],
    ['assigned + own', () => access(scope({ assigned: true, own: true })), ['r2', 'r3']],
    ['branch {B1} + own', () => access(scope({ branches: [ids.b1], own: true })), ['r1', 'r3']],
    [
      'branch {B3} + assigned',
      () => access(scope({ branches: [ids.b3], assigned: true })),
      ['r2', 'r3', 'r5'],
    ],
    [
      'own is user-relative',
      () => access(scope({ own: true }), undefined, ids.other),
      ['r1', 'r2', 'r4', 'r5'],
    ],
    [
      'assigned is user-relative',
      () => access(scope({ assigned: true }), undefined, ids.other),
      [],
    ],
    // UI branch selector: an AND over every part, never an expansion.
    ['all + filter {B1}: no chain-wide row', () => access(scope({ all: true }), [ids.b1]), ['r1']],
    [
      'branch {B1, B2} + filter {B2, B3}: cannot add B3',
      () => access(scope({ branches: [ids.b1, ids.b2] }), [ids.b2, ids.b3]),
      ['r2'],
    ],
    ['assigned + filter {B1}', () => access(scope({ assigned: true }), [ids.b1]), []],
    ['own + filter {B3}', () => access(scope({ own: true }), [ids.b3]), ['r3']],
    [
      'assigned + own + filter {B2}',
      () => access(scope({ assigned: true, own: true }), [ids.b2]),
      ['r2'],
    ],
    ['all + foreign branch filter', () => access(scope({ all: true }), [ids.fb]), []],
    // Fail closed: FALSE, never TRUE.
    ['all + empty filter', () => access(scope({ all: true }), []), []],
    ['all + malformed filter', () => access(scope({ all: true }), [`${ids.b1}' OR '1'='1`]), []],
    ['empty union', () => access(scope({})), []],
    [
      'non-canonical: all with a branch',
      () => access({ ...scope({ all: true }), branchIds: [ids.b1] }),
      [],
    ],
    [
      'non-canonical: unsorted branches',
      () => access({ ...scope({}), branchIds: [ids.b1, ids.b2].sort().reverse() }),
      [],
    ],
    ['unknown part', () => access({ ...scope({ all: true }), everything: true }), []],
    ['not a scope', () => access('all'), []],
    ['invalid user id', () => access(scope({ all: true }), undefined, 'not-a-uuid'), []],
    ['foreign branch scope', () => access(scope({ branches: [ids.fb] })), []],
  ];
  it.each(cases)('%s', async (_name, make, visible) => {
    await expectVisible(make(), visible);
  });
});

describe('scope predicates: resources and composition', () => {
  it('a part the resource cannot express matches nothing', async () => {
    await expectVisible(access(scope({ own: true, assigned: true })), [], {
      branchId: ubr.branchId,
    });
    await expectVisible(access(scope({ branches: [ids.b1], own: true })), ['r3'], {
      ownedBy: ubr.userId,
    });
    // A branch filter on a resource without a branch column: FALSE, even with `all`.
    await expectVisible(access(scope({ all: true }), [ids.b1]), [], { ownedBy: ubr.userId });
  });

  it('a function `assignedTo` gets the user id and its OR stays inside the union', async () => {
    const r: ScopedResource = {
      branchId: ubr.branchId,
      assignedTo: (userId) => sql`${ubr.createdBy} = ${userId} OR ${ubr.userId} = ${userId}`,
    };
    await expectVisible(access(scope({ assigned: true })), ['r2', 'r3'], r);
    await expectVisible(access(scope({ assigned: true }), [ids.b3]), ['r3'], r);
  });

  it('the OR-union never escapes the resource filters', async () => {
    const mixed = access(scope({ branches: [ids.b1], own: true }));
    const rows = await withTenant(ids.a, (tx) =>
      tx
        .select({ id: ubr.id })
        .from(ubr)
        .where(scopedWhere(RESOURCE, mixed, eq(ubr.id, ids.r1))),
    );
    expect(rows.map((row) => row.id)).toEqual([ids.r1]);
    // A raw OR filter cannot absorb the predicate: r4 (chain-wide) and r5 (B3) are outside {B1}.
    const raw = sql`${ubr.id} = ${ids.r4} OR ${ubr.id} = ${ids.r5}`;
    const leaked = await withTenant(ids.a, (tx) =>
      tx
        .select({ id: ubr.id })
        .from(ubr)
        .where(scopedWhere(RESOURCE, access(scope({ branches: [ids.b1] })), raw)),
    );
    expect(leaked).toEqual([]);
  });

  it('another tenant sees none of tenant A, even with `all`', async () => {
    const all = access(scope({ all: true }));
    for (const row of ROWS) {
      expect(await detail(ids.f, all, ids[row])).toBe('NOT_FOUND');
      expect(await update(ids.f, all, ids[row])).toBe('NOT_FOUND');
    }
    expect(await detail(ids.f, all, ids.f1)).toBe(ids.f1);
  });

  it('binds every value as a parameter and parenthesizes the predicate', () => {
    const dialect = new PgDialect();
    const a = access(scope({ branches: [ids.b1, ids.b2], assigned: true, own: true }), [ids.b2]);
    const query = dialect.sqlToQuery(scopePredicate(RESOURCE, a));
    for (const value of [ids.me, ids.b1, ids.b2]) {
      expect(query.sql).not.toContain(value);
      expect(query.params).toContain(value);
    }
    expect(query.sql.startsWith('(') && query.sql.endsWith(')')).toBe(true);
    const where = dialect.sqlToQuery(scopedWhere(RESOURCE, a, sql`true OR true`));
    expect(where.sql).toMatch(/^\(\(true OR true\) and \(/);
  });

  it('foundInScope returns the first row, or the scoped 404', () => {
    expect(foundInScope([1, 2])).toBe(1);
    let miss: unknown;
    try {
      foundInScope([]);
    } catch (error) {
      miss = error;
    }
    expect(miss).toBeInstanceOf(AppException);
    expect((miss as AppException).getStatus()).toBe(404);
    expect((miss as AppException).code).toBe('NOT_FOUND');
  });
});

describe('scope checked once, branch filter checked at the boundary (S1-08h)', () => {
  const user = uuidv7();
  const dialect = new PgDialect();
  const text = (access: ScopeAccess) => dialect.sqlToQuery(scopePredicate(RESOURCE, access)).sql;

  it('verifiedScope parses once and freezes; a verified scope is not parsed again', async () => {
    const b = uuidv7();
    const scope = verifiedScope({ all: false, branchIds: [b], assigned: false, own: true });
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope.branchIds)).toBe(true);
    expect(() => (scope.branchIds as string[]).push(uuidv7())).toThrow(TypeError);
    const { scopeSchema } = await import('@spamkt/shared');
    const spy = vi.spyOn(scopeSchema, 'safeParse');
    expect(text({ userId: user, scope })).toBe(text({ userId: user, scope: { ...scope } }));
    expect(spy).toHaveBeenCalledTimes(1); // the unverified copy only
    spy.mockRestore();
    expect(() =>
      verifiedScope({ all: true, branchIds: [b], assigned: false, own: false } as Scope),
    ).toThrow();
  });

  it('a malformed unverified scope still matches nothing', () => {
    const malformed = { all: false, branchIds: [], assigned: false, own: false } as Scope;
    expect(text({ userId: user, scope: malformed })).toBe('(false)');
  });

  it('parseBranchFilter: absent or `all` is no filter; ids are checked, deduplicated, bounded', () => {
    const [b1, b2] = [uuidv7(), uuidv7()].sort() as [string, string];
    const of = (value: unknown) => parseBranchFilter({ branchIds: value, page: '2' });
    expect(parseBranchFilter({})).toBeUndefined();
    expect(of(undefined)).toBeUndefined();
    expect(of('all')).toBeUndefined();
    expect(of(b1)).toEqual([b1]);
    expect(of(`${b2}, ${b1.toUpperCase()},${b2}`)).toEqual([b1, b2]);
    expect(of([b2, b1])).toEqual([b1, b2]);
    expect(parseBranchFilter({ branch: b1 }, 'branch')).toEqual([b1]);
    const many = Array.from({ length: BRANCH_FILTER_MAX_IDS }, () => uuidv7());
    expect(of(many.join(','))).toHaveLength(BRANCH_FILTER_MAX_IDS);
    // The cap counts distinct ids: repeats of one id are fine.
    expect(of(Array.from({ length: BRANCH_FILTER_MAX_IDS + 5 }, () => b1))).toEqual([b1]);
    for (const bad of [
      { branchIds: '' },
      { branchIds: ' ' },
      { branchIds: `${b1},` },
      { branchIds: 'not-a-uuid' },
      { branchIds: `all,${b1}` },
      { branchIds: ['all'] },
      { branchIds: [] },
      { branchIds: [b1, 7] },
      { branchIds: { id: b1 } },
      { branchIds: 7 },
      { branchIds: [...many, uuidv7()].join(',') },
      { 'branchIds[]': b1 },
      { 'branchIds[0]': b1 },
      { branchIds: b1, 'branchIds[]': b2 },
    ]) {
      let error: unknown;
      try {
        parseBranchFilter(bad);
      } catch (e) {
        error = e;
      }
      expect(error, JSON.stringify(bad)).toBeInstanceOf(AppException);
      expect(error).toMatchObject({ code: 'INVALID_BRANCH_FILTER' });
      expect((error as AppException).getStatus()).toBe(400);
    }
  });
});

describe('branchIn: branch membership when the branch is not a column (S15-04a, ADR 0003 M4)', () => {
  const user = uuidv7();
  const dialect = new PgDialect();
  const [b1, b2] = [uuidv7(), uuidv7()];
  const branchScope = (branchIds: string[], assigned = false): Scope => ({
    all: false,
    branchIds,
    assigned,
    own: false,
  });
  // Records every list it is called with and renders a recognisable membership term.
  const membership = () => {
    const calls: (readonly string[])[] = [];
    const branchIn = (branchIds: readonly string[]) => {
      calls.push(branchIds);
      return sql`member_of(${sql.join(
        branchIds.map((id) => sql`${id}`),
        sql`, `,
      )})`;
    };
    return { calls, branchIn };
  };
  const query = (resource: ScopedResource, access: ScopeAccess) =>
    dialect.sqlToQuery(scopePredicate(resource, access));

  it('receives the scope branch ids and the branch filter', () => {
    const { calls, branchIn } = membership();
    const got = query(
      { branchIn },
      { userId: user, scope: branchScope([b1, b2]), branchFilter: [b2] },
    );
    expect(calls).toEqual([[b1, b2], [b2]]);
    expect(got.sql.match(/member_of\(/g)).toHaveLength(2);
  });

  it('wins over the branch column when a resource has both', () => {
    const { calls, branchIn } = membership();
    const got = query(
      { branchId: ubr.branchId, branchIn },
      { userId: user, scope: branchScope([b1]), branchFilter: [b1] },
    );
    expect(calls).toHaveLength(2);
    expect(got.sql).not.toContain('"branch_id"');
  });

  it('is not called for an empty scope branch list', () => {
    const { calls, branchIn } = membership();
    const got = query(
      { branchIn, ownedBy: ubr.userId },
      {
        userId: user,
        scope: { all: false, branchIds: [], assigned: false, own: true },
      },
    );
    expect(calls).toEqual([]);
    expect(got.sql).not.toContain('member_of');
  });

  it('an empty or malformed branch filter is false, never a call', () => {
    for (const filter of [[], ['not-a-uuid'], [b1, 'x']]) {
      const { calls, branchIn } = membership();
      const got = query(
        { branchIn },
        { userId: user, scope: branchScope([b1]), branchFilter: filter },
      );
      expect(calls).toEqual([[b1]]);
      expect(got.sql.endsWith(' AND false)')).toBe(true);
    }
  });

  it('the branch filter is deduplicated before it reaches branchIn', () => {
    const { calls, branchIn } = membership();
    query({ branchIn }, { userId: user, scope: branchScope([b1]), branchFilter: [b2, b2] });
    expect(calls[1]).toEqual([b2]);
  });

  it('no column and no branchIn: a branch scope and a branch filter match nothing', () => {
    const resource: ScopedResource = { ownedBy: ubr.userId };
    expect(query(resource, { userId: user, scope: branchScope([b1]) }).sql).toBe(
      '(false AND true)',
    );
    expect(
      query(resource, {
        userId: user,
        scope: { all: true, branchIds: [], assigned: false, own: false },
        branchFilter: [b1],
      }).sql,
    ).toBe('(true AND false)');
  });

  it('binds every branch id as a parameter', () => {
    const { branchIn } = membership();
    const got = query(
      { branchIn },
      { userId: user, scope: branchScope([b1, b2]), branchFilter: [b1] },
    );
    for (const id of [b1, b2]) {
      expect(got.sql).not.toContain(id);
      expect(got.params).toContain(id);
    }
  });
});
