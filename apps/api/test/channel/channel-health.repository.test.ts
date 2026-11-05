import { type Scope, type SessionState } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  roles,
  rolePermissions,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import {
  createChannelAccount,
  markChannelAccountRemoved,
} from '../../src/modules/channel/channel-account.repository.js';
import {
  chatViewBranchScope,
  listChannelHealth,
  listChannelStatus,
} from '../../src/modules/channel/channel-health.repository.js';
import { loadPermissionInputs } from '../../src/modules/rbac/permissions.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { verifiedScope, type ScopeAccess } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { onGatewayConnection, spyClientQueries } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const asOf = new Date('2026-11-05T12:00:00.000Z');
const before = (ms: number) => new Date(asOf.getTime() - ms).toISOString();
afterAll(closeDatabase);

async function fixture() {
  const tenantId = await createTestTenant(`Health ${uuidv7()}`);
  const userId = uuidv7();
  const q1 = uuidv7();
  const q2 = uuidv7();
  const accounts = await withTenant(tenantId, async (tx) => {
    await tx
      .insert(branches)
      .values([q1, q2].map((id) => ({ id, tenantId, name: `Branch ${id}` })));
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: `User ${userId}`,
      email: `${userId}@spa.vn`,
      status: 'active',
    });
    const ids: string[] = [];
    for (const branchId of [q1, q2]) {
      const result = await createChannelAccount(
        tx,
        { tenantId, branchId, createdBy: userId, kind: 'zalo_personal' },
        1,
      );
      if (!result.ok) throw new Error('fixture refused');
      ids.push(result.id);
    }
    return ids;
  });
  return { tenantId, userId, q1, q2, a1: accounts[0]!, a2: accounts[1]! };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const access = (
  a: Fixture,
  scope: Scope = { all: true, branchIds: [], assigned: false, own: false },
): ScopeAccess => ({ userId: a.userId, scope: verifiedScope(scope) });
const branchScope = (branchIds: string[]): Scope => ({
  all: false,
  branchIds: [...branchIds].sort(),
  assigned: false,
  own: false,
});
const health = (
  a: Fixture,
  auth = access(a),
  options: { limit: number; cursor?: string; asOf: Date } = { limit: 50, asOf },
) => withTenant(a.tenantId, (tx) => listChannelHealth(tx, auth, options));
const status = (
  a: Fixture,
  auth = access(a),
  options: { limit: number; cursor?: string; asOf: Date } = { limit: 50, asOf },
) => withTenant(a.tenantId, (tx) => listChannelStatus(tx, auth, options));
const setState = (
  a: Fixture,
  id: string,
  state: SessionState,
  changed = before(0),
  probe: string | null = null,
) =>
  withTenant(a.tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_accounts
    SET session_state = ${state}, status_changed_at = ${changed}::timestamptz,
      last_probe_at = ${probe}::timestamptz WHERE id = ${id}`),
  );

describe('channel health repository', () => {
  it('counts only departures from connected in (asOf - 24h, asOf]', async () => {
    const a = await fixture();
    await withTenant(a.tenantId, async (tx) => {
      for (const [from, to, at] of [
        ['connected', 'disconnected', before(86_400_000)],
        ['connected', 'disconnected', before(86_399_999)],
        ['connected', 'disconnected', before(3_600_000)],
        ['connected', 'disconnected', before(0)],
        ['connected', 'disconnected', before(-1000)],
        ['disconnected', 'connected', before(2000)],
        ['qr_required', 'connecting', before(3000)],
        ['connected', 'taken_over', before(4000)],
      ]) {
        await tx.execute(sql`INSERT INTO channel_account_status_events
          (id, tenant_id, channel_account_id, from_state, to_state, reason, at)
          VALUES (${uuidv7()}, ${a.tenantId}, ${a.a1}, ${from}, ${to}, 'unknown', ${at}::timestamptz)`);
      }
    });
    const queries = spyClientQueries();
    let result: Awaited<ReturnType<typeof health>>;
    try {
      result = await health(a);
      const countQuery = queries.calls.find((call) => call.text.includes('SELECT count(*)::int'));
      const statement = countQuery?.text;
      expect(statement).toContain('e.tenant_id = "channel_accounts"."tenant_id"');
      expect(statement).toContain('e.channel_account_id = "channel_accounts"."id"');
    } finally {
      queries.restore();
    }
    expect(result.items.map((item) => [item.id, item.drops24h])).toEqual([
      [a.a1, 4],
      [a.a2, 0],
    ]);
    expect(Date.parse(result.asOf)).toBe(asOf.getTime());
  });

  it('isolates tenants, scopes, removed accounts and cursor pages on both lists', async () => {
    const a = await fixture();
    const b = await fixture();
    const removed = await withTenant(a.tenantId, (tx) =>
      createChannelAccount(
        tx,
        {
          tenantId: a.tenantId,
          branchId: a.q1,
          createdBy: a.userId,
          kind: 'zalo_personal',
        },
        2,
      ),
    );
    if (!removed.ok) throw new Error('fixture refused');
    await withTenant(a.tenantId, (tx) => markChannelAccountRemoved(tx, removed.id));
    for (const list of [health, status]) {
      const ids = (result: Awaited<ReturnType<typeof list>>) =>
        result.items.map((item) => ('id' in item ? item.id : item.channelAccountId));
      expect(ids(await list(a))).toEqual([a.a1, a.a2]);
      expect(ids(await list(b))).toEqual([b.a1, b.a2]);
      expect(ids(await list(a, access(a, branchScope([a.q1]))))).toEqual([a.a1]);
      expect(
        ids(await list(a, access(a, { all: false, branchIds: [], assigned: true, own: false }))),
      ).toEqual([]);
      expect(ids(await list(a, { ...access(a), scope: undefined }))).toEqual([]);
      expect(ids(await list(a, { ...access(a), branchFilter: [a.q2] }))).toEqual([a.a2]);
      expect(ids(await list(a, access(a, branchScope([b.q1]))))).toEqual([]);
      const page = await list(a, access(a), { limit: 1, asOf });
      expect(ids(page)).toEqual([a.a1]);
      expect(page.nextCursor).toBe(a.a1);
      const next = await list(a, access(a), { limit: 1, cursor: page.nextCursor!, asOf });
      expect(ids(next)).toEqual([a.a2]);
      expect(next.nextCursor).toBeNull();
    }
  });

  it('never exposes stored identity values or private keys', async () => {
    const a = await fixture();
    const secret = `identity-${uuidv7()}`;
    await onGatewayConnection(async (query) => {
      await query('BEGIN');
      try {
        await query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
        await query('UPDATE channel_accounts SET self_uid = $1 WHERE id = $2', [secret, a.a1]);
        await query('COMMIT');
      } catch (error) {
        await query('ROLLBACK');
        throw error;
      }
    });
    for (const result of [await health(a), await status(a)]) {
      expect(JSON.stringify(result)).not.toContain(secret);
      for (const item of result.items) {
        for (const key of ['selfUid', 'sessionEnc', 'sendLimits'])
          expect(item).not.toHaveProperty(key);
      }
    }
  });

  it('marks stale connected probes unconfirmed', async () => {
    const a = await fixture();
    await setState(a, a.a1, 'connected', before(0), before(240_000));
    await setState(a, a.a2, 'connected', before(0), before(60_000));
    expect((await health(a)).items.map((item) => item.unconfirmed)).toEqual([true, false]);
  });

  it('returns only four status keys and applies the disconnected grace period', async () => {
    const a = await fixture();
    await setState(a, a.a1, 'taken_over');
    await setState(a, a.a2, 'disconnected', before(360_000));
    const result = await status(a);
    expect(result.items.map((item) => item.status)).toEqual(['degraded', 'degraded']);
    for (const item of result.items)
      expect(Object.keys(item).sort()).toEqual([
        'branchId',
        'branchName',
        'channelAccountId',
        'status',
      ]);
    await setState(a, a.a2, 'disconnected', before(60_000));
    expect((await status(a)).items[1]?.status).toBe('ok');
  });

  it.each([0, -1, 101, 1.5, NaN, Infinity])('rejects limit %s before querying', async (limit) => {
    const a = await fixture();
    await withTenant(a.tenantId, async (tx) => {
      const queries = spyClientQueries();
      try {
        for (const list of [listChannelHealth, listChannelStatus]) {
          await expect(list(tx, access(a), { limit, asOf })).rejects.toThrow(
            new RangeError('Channel health limit must be an integer from 1 to 100'),
          );
        }
        expect(queries.calls).toHaveLength(0);
      } finally {
        queries.restore();
      }
    });
  });

  it('degrades connected status for missing or stale probes', async () => {
    const a = await fixture();
    await setState(a, a.a1, 'connected', before(0), null);
    await setState(a, a.a2, 'connected', before(0), before(300_001));
    expect((await status(a)).items.map((item) => item.status)).toEqual(['degraded', 'degraded']);
    await setState(a, a.a1, 'connected', before(0), before(300_000));
    await setState(a, a.a2, 'connected', before(0), before(60_000));
    expect((await status(a)).items.map((item) => item.status)).toEqual(['ok', 'ok']);
  });

  it('returns long branch names without failing either response schema', async () => {
    const a = await fixture();
    const name = `Branch ${a.q1} ${'x'.repeat(201)}`;
    await withTenant(a.tenantId, (tx) =>
      tx.update(branches).set({ name }).where(eq(branches.id, a.q1)),
    );
    for (const list of [health, status]) {
      expect((await list(a)).items.find((item) => item.branchId === a.q1)?.branchName).toBe(name);
    }
  });

  it('does not promote an invalid chat.view own grant into branch access', async () => {
    const a = await fixture();
    const roleId = uuidv7();
    await withTenant(a.tenantId, async (tx) => {
      await tx
        .insert(roles)
        .values({ id: roleId, tenantId: a.tenantId, name: `Invalid ${roleId}` });
      await tx.insert(rolePermissions).values([
        { tenantId: a.tenantId, roleId, permissionKey: 'chat.view', scope: 'own' },
        { tenantId: a.tenantId, roleId, permissionKey: 'customer.view', scope: 'branch' },
      ]);
      await tx.insert(userBranchRoles).values({
        tenantId: a.tenantId,
        userId: a.userId,
        branchId: a.q1,
        roleId,
      });
      expect(await chatViewBranchScope(tx, a.userId)).toBeUndefined();
    });
  });

  it('derives chat branches from assignments without mutating loaded grants', async () => {
    const a = await fixture();
    const sale = uuidv7(),
      combined = uuidv7(),
      doctor = uuidv7(),
      custom = uuidv7(),
      q2sale = uuidv7();
    await withTenant(a.tenantId, async (tx) => {
      const ids = await seedSystemRoles(tx, a.tenantId);
      await tx.insert(users).values(
        [sale, combined, doctor, custom, q2sale].map((id) => ({
          id,
          tenantId: a.tenantId,
          fullName: `User ${id}`,
          email: `${id}@spa.vn`,
          status: 'active' as const,
        })),
      );
      const customRole = uuidv7();
      await tx
        .insert(roles)
        .values({ id: customRole, tenantId: a.tenantId, name: `Custom ${customRole}` });
      await tx.insert(rolePermissions).values({
        tenantId: a.tenantId,
        roleId: customRole,
        permissionKey: 'customer.view',
        scope: 'assigned',
      });
      await tx.insert(userBranchRoles).values(
        [
          { userId: sale, roleId: ids.sale, branchId: a.q1 },
          { userId: combined, roleId: ids.technician, branchId: a.q1 },
          { userId: combined, roleId: ids.sale, branchId: a.q2 },
          { userId: doctor, roleId: ids.doctor, branchId: a.q1 },
          { userId: custom, roleId: customRole, branchId: a.q1 },
          { userId: q2sale, roleId: ids.sale, branchId: a.q2 },
        ].map((assignment) => ({ ...assignment, tenantId: a.tenantId })),
      );
    });
    await withTenant(a.tenantId, async (tx) => {
      const original = await loadPermissionInputs(tx, sale);
      expect(await chatViewBranchScope(tx, sale)).toEqual(branchScope([a.q1]));
      expect(await loadPermissionInputs(tx, sale)).toEqual(original);
      expect(await chatViewBranchScope(tx, combined)).toEqual(branchScope([a.q1, a.q2]));
      expect(await chatViewBranchScope(tx, doctor)).toEqual({
        all: true,
        branchIds: [],
        assigned: false,
        own: false,
      });
      expect(await chatViewBranchScope(tx, custom)).toBeUndefined();
      expect(await chatViewBranchScope(tx, uuidv7())).toBeUndefined();
    });
    await withTenant(a.tenantId, (tx) =>
      tx
        .update(branches)
        .set({ status: 'archived', archivedAt: asOf })
        .where(eq(branches.id, a.q2)),
    );
    await withTenant(a.tenantId, async (tx) => {
      expect(await chatViewBranchScope(tx, q2sale)).toBeUndefined();
      expect(await chatViewBranchScope(tx, combined)).toEqual(branchScope([a.q1]));
    });
  });
});
