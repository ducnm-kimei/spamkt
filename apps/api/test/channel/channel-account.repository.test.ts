// S2-03b: spa_app repository integration, RLS ownership, column grants and branch-lock limits.
// Fresh tenants isolate every test; no global catalogue writes or table-wide count assertions.
import { channelAccountSchema } from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, channelAccounts, users } from '../../src/db/schema/index.js';
import {
  accountBelongsToTenant,
  accountOfTenant,
  CHANNEL_ACCOUNT_COLUMNS,
  createChannelAccount,
  listChannelAccounts,
  findActiveChannelAccount,
  markChannelAccountRemoved,
  requestRunning,
  lockBranch,
} from '../../src/modules/channel/channel-account.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { relayOwnership } from '../../src/platform/outbox/relay.js';
import { platformHealthRow } from '../support/platform-health.js';
import { createTestTenant } from '../support/tenant-fixture.js';

async function fixture() {
  const tenantId = await createTestTenant('Channel repository');
  const branchId = uuidv7();
  const createdBy = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
    await tx.insert(users).values({
      id: createdBy,
      tenantId,
      fullName: `Owner ${createdBy}`,
      email: `${createdBy}@spa.vn`,
    });
  });
  return { tenantId, branchId, createdBy, kind: 'zalo_personal' as const };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** S15-03b: the owner's channel.connect access (`all`); scoped cases: the branches repository test. */
const ownerAccess = (a: Fixture) => ({
  userId: a.createdBy,
  scope: { all: true, branchIds: [], assigned: false, own: false },
});
const create = (a: Fixture, limit = 1) =>
  withTenant(a.tenantId, (tx) => createChannelAccount(tx, a, limit));
const remove = (a: Fixture, id: string) =>
  withTenant(a.tenantId, (tx) =>
    tx.execute(sql`
  UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped', removed_at = now()
  WHERE id = ${id}
`),
  );
afterAll(closeDatabase);

describe('accountBelongsToTenant', () => {
  it('accepts only own active accounts, including through relayOwnership', async () => {
    const a = await fixture();
    const b = await fixture();
    const own = await create(a);
    const foreign = await create(b);
    if (!own.ok || !foreign.ok) throw new Error('fixture creation refused');
    expect(await withTenant(a.tenantId, (tx) => accountBelongsToTenant(tx, own.id))).toBe(true);
    expect(await withTenant(b.tenantId, (tx) => accountBelongsToTenant(tx, own.id))).toBe(false);
    for (const id of [uuidv7(), 'not-a-uuid']) {
      expect(await withTenant(a.tenantId, (tx) => accountBelongsToTenant(tx, id))).toBe(false);
    }
    const owns = relayOwnership(accountBelongsToTenant);
    expect(await owns(a.tenantId, own.id)).toBe(true);
    expect(await owns(a.tenantId, foreign.id)).toBe(false);
    await remove(a, own.id);
    expect(await withTenant(a.tenantId, (tx) => accountBelongsToTenant(tx, own.id))).toBe(false);
  });
  it('rejects malformed ids without querying', async () => {
    const a = await fixture();
    await withTenant(a.tenantId, async (tx) => {
      // An accidental query after this statement would fail with division_by_zero's aborted tx.
      await tx.execute(sql`SAVEPOINT malformed_id`);
      await tx.execute(sql`SELECT 1/0`).catch(() => undefined);
      expect(await accountBelongsToTenant(tx, 'not-a-uuid')).toBe(false);
      await tx.execute(sql`ROLLBACK TO SAVEPOINT malformed_id`);
    });
  });
});

describe('accountOfTenant', () => {
  it('accepts own accounts of any lifecycle and refuses foreign or malformed ids', async () => {
    const a = await fixture();
    const b = await fixture();
    const own = await create(a);
    const foreign = await create(b);
    if (!own.ok || !foreign.ok) throw new Error('fixture creation refused');
    const of = (tenantId: string, id: string) =>
      withTenant(tenantId, (tx) => accountOfTenant(tx, id));
    expect(await of(a.tenantId, own.id)).toBe(true);
    expect(await of(a.tenantId, foreign.id)).toBe(false);
    for (const id of [uuidv7(), 'not-a-uuid']) expect(await of(a.tenantId, id)).toBe(false);
    await remove(a, own.id);
    expect(await of(a.tenantId, own.id)).toBe(true); // removed is still the tenant's account
    expect(await withTenant(a.tenantId, (tx) => accountBelongsToTenant(tx, own.id))).toBe(false);
    expect(await of(b.tenantId, own.id)).toBe(false);
  });
});

describe('createChannelAccount', () => {
  it.each([1, 2])('enforces limit %i and releases capacity on removal', async (limit) => {
    const a = await fixture();
    const ids: string[] = [];
    for (let i = 0; i < limit; i++) {
      const result = await create(a, limit);
      expect(result.ok).toBe(true);
      if (result.ok) ids.push(result.id);
    }
    expect(await create(a, limit)).toEqual({ ok: false, code: 'CHANNEL_ACCOUNT_LIMIT' });
    await remove(a, ids[0]!);
    expect((await create(a, limit)).ok).toBe(true);
  });
  it('refuses an archived branch', async () => {
    const a = await fixture();
    await withTenant(a.tenantId, (tx) =>
      tx
        .update(branches)
        .set({ status: 'archived', archivedAt: new Date() })
        .where(eq(branches.id, a.branchId)),
    );
    expect(await create(a)).toEqual({ ok: false, code: 'BRANCH_ARCHIVED' });
  });
  it('hides foreign and missing branches', async () => {
    const a = await fixture();
    const b = await fixture();
    for (const branchId of [b.branchId, uuidv7()]) {
      expect(await create({ ...a, branchId })).toEqual({ ok: false, code: 'BRANCH_NOT_FOUND' });
    }
  });
  it.each([0, 1.5])('rejects invalid programming limit %s', async (limit) => {
    const a = await fixture();
    await expect(create(a, limit)).rejects.toThrow(RangeError);
  });
  it.each(['zalo_personal', 'zalo_oa'] as const)(
    'inserts %s with defaults and a readable projection',
    async (kind) => {
      const a = await fixture();
      const id = uuidv7();
      expect(
        await withTenant(a.tenantId, (tx) => createChannelAccount(tx, { ...a, kind, id }, 1)),
      ).toEqual({ ok: true, id });
      const rows = await withTenant(a.tenantId, (tx) =>
        tx.select(CHANNEL_ACCOUNT_COLUMNS).from(channelAccounts).where(eq(channelAccounts.id, id)),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id,
        kind,
        lifecycle: 'active',
        desiredState: 'running',
        sessionState: 'qr_required',
        createdBy: a.createdBy,
      });
    },
  );
  it('serialises simultaneous connects under the branch lock', async () => {
    const a = await fixture();
    let locked!: () => void;
    const firstLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let requested!: () => void;
    const secondRequested = new Promise<void>((resolve) => {
      requested = resolve;
    });
    const results = await Promise.all([
      withTenant(a.tenantId, async (tx) => {
        const result = await createChannelAccount(tx, a, 1);
        locked();
        await secondRequested;
        // Keep the lock while the second transaction issues its branch lock request.
        await tx.execute(sql`SELECT pg_sleep(0.2)`);
        return result;
      }),
      withTenant(a.tenantId, async (tx) => {
        await firstLocked;
        const result = createChannelAccount(tx, a, 1);
        requested();
        return result;
      }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: 'CHANNEL_ACCOUNT_LIMIT' }]);
    const rows = await withTenant(a.tenantId, (tx) =>
      tx
        .select({ id: channelAccounts.id })
        .from(channelAccounts)
        .where(
          and(eq(channelAccounts.branchId, a.branchId), eq(channelAccounts.lifecycle, 'active')),
        ),
    );
    expect(rows).toHaveLength(1);
  });
  it('projects exactly the columns spa_app may SELECT', async () => {
    const a = await fixture();
    expect(Object.keys(CHANNEL_ACCOUNT_COLUMNS)).not.toContain('sessionEnc');
    const grants = await withTenant(a.tenantId, (tx) =>
      tx.execute<{ column_name: string }>(sql`
      SELECT column_name FROM information_schema.column_privileges
      WHERE table_schema = 'public' AND table_name = 'channel_accounts'
        AND grantee = 'spa_app' AND privilege_type = 'SELECT'
    `),
    );
    expect(
      Object.values(CHANNEL_ACCOUNT_COLUMNS)
        .map((column) => column.name)
        .sort(),
    ).toEqual(grants.rows.map((row) => row.column_name).sort());
  });
});

describe('channel account lifecycle helpers', () => {
  it('lists only own active accounts, paginates and filters by branch', async () => {
    const a = await fixture();
    const b = await fixture();
    const secondBranch = uuidv7();
    await withTenant(a.tenantId, (tx) =>
      tx.insert(branches).values({
        id: secondBranch,
        tenantId: a.tenantId,
        name: `Branch ${secondBranch}`,
      }),
    );
    const first = await create(a, 2);
    const removed = await create(a, 2);
    const second = await create({ ...a, branchId: secondBranch });
    const foreign = await create(b);
    if (!first.ok || !removed.ok || !second.ok || !foreign.ok) throw new Error('fixture refused');
    await remove(a, removed.id);
    const page = await withTenant(a.tenantId, (tx) =>
      listChannelAccounts(tx, ownerAccess(a), { limit: 1 }),
    );
    expect(page.items.map((item) => item.id)).toEqual([first.id]);
    expect(page.nextCursor).toBe(first.id);
    const next = await withTenant(a.tenantId, (tx) =>
      listChannelAccounts(tx, ownerAccess(a), {
        limit: 1,
        cursor: page.nextCursor!,
      }),
    );
    expect(next.items.map((item) => item.id)).toEqual([second.id]);
    expect(next.nextCursor).toBeNull();
    for (const item of [...page.items, ...next.items]) {
      expect(channelAccountSchema.parse(item)).toEqual(item);
      expect(item).not.toHaveProperty('selfUid');
    }
    const filtered = await withTenant(a.tenantId, (tx) =>
      listChannelAccounts(tx, ownerAccess(a), {
        limit: 50,
        branchId: secondBranch,
      }),
    );
    expect(filtered.items.map((item) => item.id)).toEqual([second.id]);
  });
  it('finds and locks own active accounts and hides foreign, removed and malformed ids', async () => {
    const a = await fixture();
    const b = await fixture();
    const own = await create(a);
    const foreign = await create(b);
    if (!own.ok || !foreign.ok) throw new Error('fixture refused');
    expect(
      await withTenant(a.tenantId, (tx) => findActiveChannelAccount(tx, own.id, 'no_key_update')),
    ).toMatchObject({ id: own.id });
    await remove(a, own.id);
    for (const id of [foreign.id, own.id, 'not-a-uuid']) {
      expect(
        await withTenant(a.tenantId, (tx) => findActiveChannelAccount(tx, id)),
      ).toBeUndefined();
    }
    expect(await withTenant(a.tenantId, (tx) => lockBranch(tx, b.branchId))).toBe(false);
    expect(await withTenant(a.tenantId, (tx) => lockBranch(tx, a.branchId))).toBe(true);
  });
  it('removes once and releases the branch capacity', async () => {
    const a = await fixture();
    const result = await create(a);
    if (!result.ok) throw new Error('fixture refused');
    expect(await withTenant(a.tenantId, (tx) => markChannelAccountRemoved(tx, result.id))).toBe(1);
    const [row] = await withTenant(a.tenantId, (tx) =>
      tx
        .select(CHANNEL_ACCOUNT_COLUMNS)
        .from(channelAccounts)
        .where(eq(channelAccounts.id, result.id)),
    );
    expect(row).toMatchObject({ lifecycle: 'removed', desiredState: 'stopped' });
    expect(row?.removedAt).toBeInstanceOf(Date);
    expect(await withTenant(a.tenantId, (tx) => markChannelAccountRemoved(tx, result.id))).toBe(0);
    expect((await create(a)).ok).toBe(true);
  });
  it('requests running only for stopped active accounts', async () => {
    const a = await fixture();
    const result = await create(a);
    if (!result.ok) throw new Error('fixture refused');
    await withTenant(a.tenantId, async (tx) => {
      expect(await requestRunning(tx, result.id)).toBe(0);
      await tx.execute(
        sql`UPDATE channel_accounts SET desired_state = 'stopped' WHERE id = ${result.id}`,
      );
      expect(await requestRunning(tx, result.id)).toBe(1);
      expect(await findActiveChannelAccount(tx, result.id)).toMatchObject({
        desiredState: 'running',
      });
    });
  });
});

// S2-18b, Q-25 (b), erd.md decision 15: connect and remove sync the platform copy in their own
// transaction (read back as spa_platform); requestRunning (desired_state) is not mirrored.
describe('platform health copy', () => {
  it('creates a qr_required row on connect and deletes it on removal, per tenant', async () => {
    const a = await fixture();
    const b = await fixture();
    const own = await create(a);
    const foreign = await create(b);
    if (!own.ok || !foreign.ok) throw new Error('fixture refused');
    expect(await platformHealthRow(own.id)).toMatchObject({
      accountTenantId: a.tenantId,
      kind: 'zalo_personal',
      sessionState: 'qr_required',
      statusReason: null,
      closeCode: null,
      lastEventAt: null,
      lastProbeAt: null,
      recentDrops: [],
    });
    const foreignBefore = await platformHealthRow(foreign.id);
    expect(foreignBefore).toMatchObject({ accountTenantId: b.tenantId });
    expect(await withTenant(a.tenantId, (tx) => markChannelAccountRemoved(tx, own.id))).toBe(1);
    expect(await platformHealthRow(own.id)).toBeUndefined();
    expect(await withTenant(a.tenantId, (tx) => markChannelAccountRemoved(tx, own.id))).toBe(0);
    expect(await platformHealthRow(own.id)).toBeUndefined();
    expect(await platformHealthRow(foreign.id)).toEqual(foreignBefore);
  });
  it('writes no row when the connecting transaction rolls back', async () => {
    const a = await fixture();
    const id = uuidv7();
    await expect(
      withTenant(a.tenantId, async (tx) => {
        expect(await createChannelAccount(tx, { ...a, id }, 1)).toEqual({ ok: true, id });
        throw new Error('ROLLBACK_AFTER_CONNECT');
      }),
    ).rejects.toThrow('ROLLBACK_AFTER_CONNECT');
    expect(await platformHealthRow(id)).toBeUndefined();
  });
  it('leaves the row untouched on requestRunning', async () => {
    const a = await fixture();
    const result = await create(a);
    if (!result.ok) throw new Error('fixture refused');
    const before = await platformHealthRow(result.id);
    expect(before).toMatchObject({ sessionState: 'qr_required' });
    await withTenant(a.tenantId, async (tx) => {
      await tx.execute(
        sql`UPDATE channel_accounts SET desired_state = 'stopped' WHERE id = ${result.id}`,
      );
      expect(await requestRunning(tx, result.id)).toBe(1);
    });
    expect(await platformHealthRow(result.id)).toEqual(before);
  });
});
