// S15-03b (ADR 0003 M9): channel.connect scoped by the account's branch list (connectScope), and
// the branch-links page. spa_app inside withTenant; fresh tenants isolate every test.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import {
  accountLinkCount,
  coversBranch,
  listBranchLinks,
} from '../../src/modules/channel/channel-account-branches.repository.js';
import {
  createChannelAccount,
  findConnectableAccount,
  listChannelAccounts,
} from '../../src/modules/channel/channel-account.repository.js';
import type { ScopeAccess } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

async function fixture() {
  const tenantId = await createTestTenant(`Channel links ${uuidv7()}`);
  const b1 = uuidv7();
  const b2 = uuidv7();
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values([
      { id: b1, tenantId, name: `Branch ${b1}` },
      { id: b2, tenantId, name: `Branch ${b2}` },
    ]);
    await tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: `Owner ${userId}`, email: `${userId}@spa.vn` });
  });
  return { tenantId, b1, b2, userId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function account(a: Fixture, branchId: string): Promise<string> {
  const result = await withTenant(a.tenantId, (tx) =>
    createChannelAccount(
      tx,
      { tenantId: a.tenantId, branchId, kind: 'zalo_personal', createdBy: a.userId },
      10,
    ),
  );
  if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return result.id;
}
async function link(a: Fixture, accountId: string, branchId: string) {
  await withTenant(a.tenantId, (tx) =>
    tx.execute(sql`
      INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
      VALUES (${a.tenantId}, ${accountId}, ${branchId})
    `),
  );
}
const branchAccess = (a: Fixture, branchIds: string[]): ScopeAccess => ({
  userId: a.userId,
  scope: { all: false, branchIds, assigned: false, own: false },
});
const allAccess = (a: Fixture): ScopeAccess => ({
  userId: a.userId,
  scope: { all: true, branchIds: [], assigned: false, own: false },
});
const listed = async (a: Fixture, access: ScopeAccess) =>
  (await withTenant(a.tenantId, (tx) => listChannelAccounts(tx, access, { limit: 100 }))).items.map(
    (item) => item.id,
  );

afterAll(async () => {
  await closeDatabase();
});

describe('connectScope (S15-03b)', () => {
  it('a branch scope reaches accounts linked to one of its branches, never only-elsewhere ones', async () => {
    const a = await fixture();
    const onB1 = await account(a, a.b1);
    const onBoth = await account(a, a.b1);
    await link(a, onBoth, a.b2);
    const onB2 = await account(a, a.b2);
    const access = branchAccess(a, [a.b1]);
    const ids = await listed(a, access);
    expect(ids).toContain(onB1);
    expect(ids).toContain(onBoth);
    expect(ids).not.toContain(onB2);
    // The B2 link of a shared account also counts from B2's side.
    expect(await listed(a, branchAccess(a, [a.b2]))).toEqual([onBoth, onB2].sort());
    // The same predicate on detail reads.
    await withTenant(a.tenantId, async (tx) => {
      expect(await findConnectableAccount(tx, access, onBoth)).toMatchObject({ id: onBoth });
      expect(await findConnectableAccount(tx, access, onB2)).toBeUndefined();
    });
    // The owner (`all`) sees every active account.
    expect((await listed(a, allAccess(a))).sort()).toEqual([onB1, onBoth, onB2].sort());
  });

  it('the branchId filter matches every account linked to that branch, within the scope', async () => {
    const a = await fixture();
    const onB1 = await account(a, a.b1);
    const onBoth = await account(a, a.b1);
    await link(a, onBoth, a.b2);
    const page = await withTenant(a.tenantId, (tx) =>
      listChannelAccounts(tx, allAccess(a), { limit: 100, branchId: a.b2 }),
    );
    expect(page.items.map((item) => item.id)).toEqual([onBoth]);
    const b1 = await withTenant(a.tenantId, (tx) =>
      listChannelAccounts(tx, branchAccess(a, [a.b2]), { limit: 100, branchId: a.b1 }),
    );
    expect(b1.items.map((item) => item.id)).toEqual([onBoth]);
    expect(onB1).toBeDefined();
  });

  it('fails closed: another tenant, an empty branch list, a malformed scope; matches upper-case ids', async () => {
    const a = await fixture();
    const b = await fixture();
    const own = await account(a, a.b1);
    const foreign = await account(b, b.b1);
    // Another tenant's account, even with its branch id in the scope: RLS + the link's tenant.
    expect(await listed(a, branchAccess(a, [b.b1]))).toEqual([]);
    expect(await listed(a, allAccess(a))).not.toContain(foreign);
    expect(await listed(a, branchAccess(a, []))).toEqual([]);
    const malformed = [
      { userId: a.userId, scope: undefined },
      { userId: a.userId, scope: { all: true, branchIds: [a.b1], assigned: false, own: false } },
      { userId: a.userId, scope: { all: false, branchIds: ['x'], assigned: false, own: false } },
      { userId: 'not-a-uuid', scope: { all: true, branchIds: [], assigned: false, own: false } },
      {
        userId: a.userId,
        scope: { all: false, branchIds: [a.b1], assigned: false, own: false, extra: true },
      },
    ] as unknown as ScopeAccess[];
    for (const access of malformed) expect(await listed(a, access)).toEqual([]);
    // `assigned` / `own` never match an account.
    expect(
      await listed(a, {
        userId: a.userId,
        scope: { all: false, branchIds: [], assigned: true, own: true },
      }),
    ).toEqual([]);
    expect(await listed(a, branchAccess(a, [a.b1.toUpperCase()]))).toEqual([own]);
  });

  it('coversBranch: `all`, a listed branch (any case); never an unlisted one or a bad scope', async () => {
    const a = await fixture();
    expect(coversBranch(allAccess(a), a.b2)).toBe(true);
    expect(coversBranch(branchAccess(a, [a.b1]), a.b1.toUpperCase())).toBe(true);
    expect(coversBranch(branchAccess(a, [a.b1]), a.b2)).toBe(false);
    expect(coversBranch(branchAccess(a, []), a.b1)).toBe(false);
    expect(coversBranch({ userId: a.userId, scope: undefined }, a.b1)).toBe(false);
  });

  it('accountLinkCount counts every link row, archived branches included', async () => {
    const a = await fixture();
    const id = await account(a, a.b1);
    await link(a, id, a.b2);
    await withTenant(a.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE branches SET status = 'archived', archived_at = now() WHERE id = ${a.b2}`,
      ),
    );
    expect(await withTenant(a.tenantId, (tx) => accountLinkCount(tx, id))).toBe(2);
  });
});

describe('listBranchLinks (S15-03b)', () => {
  it('returns every link row of a visible account (the B2 row too), paged by account id', async () => {
    const a = await fixture();
    const first = await account(a, a.b1);
    await link(a, first, a.b2);
    const second = await account(a, a.b1);
    const hidden = await account(a, a.b2);
    const access = branchAccess(a, [a.b1]);
    const page = await withTenant(a.tenantId, (tx) => listBranchLinks(tx, access, { limit: 1 }));
    expect(page.items).toEqual([
      {
        channelAccountId: first,
        branches: [
          { branchId: a.b1, isDefault: true },
          { branchId: a.b2, isDefault: false },
        ].sort((x, y) => (x.branchId < y.branchId ? -1 : 1)),
      },
    ]);
    expect(page.nextCursor).toBe(first);
    const next = await withTenant(a.tenantId, (tx) =>
      listBranchLinks(tx, access, { limit: 1, cursor: page.nextCursor! }),
    );
    expect(next.items).toEqual([
      { channelAccountId: second, branches: [{ branchId: a.b1, isDefault: false }] },
    ]);
    expect(next.nextCursor).toBeNull();
    expect(JSON.stringify([page, next])).not.toContain(hidden);
    const none = await withTenant(a.tenantId, (tx) =>
      listBranchLinks(tx, branchAccess(a, []), { limit: 10 }),
    );
    expect(none).toEqual({ items: [], nextCursor: null });
  });
});
