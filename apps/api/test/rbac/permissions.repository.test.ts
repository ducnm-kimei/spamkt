// Effective permission inputs (S1-08d) against the real schema as spa_app under RLS: the snapshot
// a user's permissions are computed from, the tenant's RBAC revision read in the same statement,
// the four permission cases of permissions.md §8 (allowed, missing permission, out of scope,
// another tenant invisible), stored invalid grants granting nothing, and malformed rows failing
// closed. Every test makes its own tenants (fresh UUID v7), so no state of an earlier run matters.
import { scopeOf } from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  rbacRevisions,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import {
  loadEffectivePermissions,
  loadPermissionInputs,
  PermissionInputsError,
  UNCHANGED,
} from '../../src/modules/rbac/permissions.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { errorSqlState, spyClientQueries } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

type Grant = readonly [permission: string, scope: 'own' | 'assigned' | 'branch' | 'all'];

/**
 * A tenant with active branches b1, b2 and archived b3, a custom role "Lễ tân" (`grants`), and
 * user `lan` assigned that role at b1 and at b3 (archived after the assignment).
 */
async function rbacTenant(name: string, grants: readonly Grant[]) {
  const tenantId = await createTestTenant(name);
  const [b1, b2, b3] = [uuidv7(), uuidv7(), uuidv7()].sort();
  const ids = { tenantId, b1: b1!, b2: b2!, b3: b3!, role: uuidv7(), lan: uuidv7() };
  await withTenant(tenantId, async (tx) => {
    await tx
      .insert(branches)
      .values(
        [ids.b1, ids.b2, ids.b3].map((id, i) => ({ id, tenantId, name: `${name} CS${i + 1}` })),
      );
    await tx.insert(roles).values({ id: ids.role, tenantId, name: 'Lễ tân' });
    if (grants.length > 0) {
      await tx
        .insert(rolePermissions)
        .values(
          grants.map(([key, scope]) => ({ tenantId, roleId: ids.role, permissionKey: key, scope })),
        );
    }
    await addUser(tx, tenantId, ids.lan, 'active');
    await tx.insert(userBranchRoles).values(
      [ids.b1, ids.b3].map((branchId) => ({
        tenantId,
        userId: ids.lan,
        branchId,
        roleId: ids.role,
      })),
    );
    await tx
      .update(branches)
      .set({ status: 'archived', archivedAt: new Date() })
      .where(eq(branches.id, ids.b3));
  });
  return ids;
}

function addUser(tx: Tx, tenantId: string, id: string, status: 'active' | 'invited' | 'disabled') {
  return tx.insert(users).values({
    id,
    tenantId,
    fullName: 'Nhân viên',
    email: `${id}@spa.vn`,
    status,
    disabledAt: status === 'disabled' ? new Date() : null,
  });
}

/** A uuid Postgres accepts that z.uuid() (RFC 9562) refuses: version nibble 0. */
const nonRfc = () => {
  const id = uuidv7();
  return `${id.slice(0, 14)}0${id.slice(15)}`;
};

const storedRevision = (tenantId: string) =>
  withTenant(tenantId, async (tx) => (await tx.select().from(rbacRevisions))[0]?.revision ?? 0);

describe('loadPermissionInputs', () => {
  it('returns the stored snapshot and the revision it was read at', async () => {
    const t = await rbacTenant('Spa inputs', [
      ['chat.view', 'branch'],
      ['customer.view', 'assigned'],
    ]);
    const inputs = await withTenant(t.tenantId, (tx) => loadPermissionInputs(tx, t.lan));
    expect(inputs).toEqual({
      revision: await storedRevision(t.tenantId),
      epoch: expect.stringMatching(/^[0-9]+:[0-9]+$/),
      userStatus: 'active',
      assignments: [t.b1, t.b3].map((id) => ({
        branch: { id, status: id === t.b3 ? 'archived' : 'active' },
        role: {
          id: t.role,
          systemKey: null,
          grants: [
            { permission: 'chat.view', scope: 'branch' },
            { permission: 'customer.view', scope: 'assigned' },
          ],
        },
      })),
      activeBranchIds: [t.b1, t.b2],
    });
    expect(inputs!.revision).toBeGreaterThan(0);
  });

  it('case 1: allowed at the assigned branch; chain-wide owner covers the tenant', async () => {
    const t = await rbacTenant('Spa allowed', [['chat.view', 'branch']]);
    const owner = uuidv7();
    await withTenant(t.tenantId, async (tx) => {
      const ids = await seedSystemRoles(tx, t.tenantId);
      await addUser(tx, t.tenantId, owner, 'active');
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: t.tenantId, userId: owner, branchId: null, roleId: ids.owner });
    });
    const [lan, own] = await withTenant(t.tenantId, async (tx) => [
      await loadEffectivePermissions(tx, t.lan),
      await loadEffectivePermissions(tx, owner),
    ]);
    expect(scopeOf(lan!.effective, 'chat.view')).toEqual({
      all: false,
      branchIds: [t.b1],
      assigned: false,
      own: false,
    });
    expect(own!.effective.isOwner).toBe(true);
    expect(scopeOf(own!.effective, 'channel.connect')?.all).toBe(true);
    expect(own!.revision).toBe(lan!.revision);
  });

  it('case 2: a permission the roles lack is absent; no assignment means nothing', async () => {
    const t = await rbacTenant('Spa missing', [['chat.view', 'branch']]);
    const loner = uuidv7();
    await withTenant(t.tenantId, (tx) => addUser(tx, t.tenantId, loner, 'active'));
    const [lan, alone] = await withTenant(t.tenantId, async (tx) => [
      await loadEffectivePermissions(tx, t.lan),
      await loadEffectivePermissions(tx, loner),
    ]);
    expect(scopeOf(lan!.effective, 'customer.export')).toBeUndefined();
    expect(alone!.effective).toEqual({ isOwner: false, permissions: {} });
  });

  it('case 3: other and archived branches stay out of scope; inactive users get nothing', async () => {
    const t = await rbacTenant('Spa scope', [['chat.assign', 'branch']]);
    const chain = uuidv7();
    const invited = uuidv7();
    const disabled = uuidv7();
    await withTenant(t.tenantId, async (tx) => {
      await addUser(tx, t.tenantId, chain, 'active');
      await addUser(tx, t.tenantId, invited, 'invited');
      await addUser(tx, t.tenantId, disabled, 'active');
      await tx.insert(userBranchRoles).values(
        [chain, invited, disabled].map((userId) => ({
          tenantId: t.tenantId,
          userId,
          branchId: null,
          roleId: t.role,
        })),
      );
      await tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, disabled));
    });
    const load = (id: string) =>
      withTenant(t.tenantId, (tx) => loadEffectivePermissions(tx, id)).then((r) => r!.effective);
    // b1 only: b2 is another branch, b3 (also assigned) is archived.
    expect(scopeOf(await load(t.lan), 'chat.assign')?.branchIds).toEqual([t.b1]);
    // Chain-wide `branch`: today's active branches, never the archived one.
    expect(scopeOf(await load(chain), 'chat.assign')?.branchIds).toEqual([t.b1, t.b2]);
    expect(await load(invited)).toEqual({ isOwner: false, permissions: {} });
    expect(await load(disabled)).toEqual({ isOwner: false, permissions: {} });
  });

  it('case 4: another tenant sees neither the user, the branches nor the revision', async () => {
    const a = await rbacTenant('Spa A', [['chat.view', 'branch']]);
    const b = await rbacTenant('Spa B', [['chat.view', 'all']]);
    const fresh = await createTestTenant('Spa empty');
    const newcomer = uuidv7();
    await withTenant(fresh, (tx) => addUser(tx, fresh, newcomer, 'active'));
    const fromB = await withTenant(b.tenantId, async (tx) => ({
      foreignUser: await loadPermissionInputs(tx, a.lan),
      own: await loadPermissionInputs(tx, b.lan),
    }));
    expect(fromB.foreignUser).toBeUndefined();
    expect(fromB.own!.activeBranchIds).toEqual([b.b1, b.b2]);
    expect(fromB.own!.assignments.map((x) => x.role.id)).toEqual([b.role, b.role]);
    expect(fromB.own!.revision).toBe(await storedRevision(b.tenantId));
    // A tenant with only a user (since 0022 its INSERT took the lock, creating the tenant's row)
    // reads its own revision, never another tenant's.
    const freshRevision = await storedRevision(fresh);
    expect(freshRevision).toBeGreaterThan(0);
    expect(freshRevision).not.toBe(await storedRevision(b.tenantId));
    const empty = await withTenant(fresh, async (tx) => ({
      foreignUser: await loadPermissionInputs(tx, a.lan),
      own: await loadPermissionInputs(tx, newcomer),
    }));
    expect(empty.foreignUser).toBeUndefined();
    expect(empty.own).toEqual({
      revision: freshRevision,
      epoch: fromB.own!.epoch, // one database, one epoch
      userStatus: 'active',
      assignments: [],
      activeBranchIds: [],
    });
  });

  it('a tenant without an rbac_revisions row reads revision 0, never another tenant\'s', async () => {
    // Since 0022 any RBAC statement (a users INSERT included) creates the row, so a tenant with no
    // RBAC rows at all is the one left without it (tenants from before 0022 without a change). The
    // revision is observable without a user: `unless` at exactly that version yields UNCHANGED.
    const b = await rbacTenant('Spa B rev', [['chat.view', 'all']]);
    const fromB = await withTenant(b.tenantId, (tx) => loadPermissionInputs(tx, b.lan));
    const bare = await createTestTenant('Spa no revision');
    const epoch = fromB!.epoch;
    const probe = (revision: number) =>
      withTenant(bare, (tx) => loadEffectivePermissions(tx, uuidv7(), { revision, epoch }));
    expect(await withTenant(bare, (tx) => tx.select().from(rbacRevisions))).toEqual([]);
    expect(await probe(0)).toBe(UNCHANGED);
    expect(await probe(fromB!.revision)).toBeUndefined(); // not B's revision: no user, undefined
  });

  it('stored grants the catalogue refuses grant nothing (fail closed per grant)', async () => {
    const t = await rbacTenant('Spa invalid grants', [
      ['chat.view', 'branch'],
      ['foo.bar', 'all'], // unknown permission
      ['shift.register', 'all'], // scope the permission does not accept
      ['audit.view', 'branch'], // withheld until S1-23
    ]);
    const r = await withTenant(t.tenantId, (tx) => loadEffectivePermissions(tx, t.lan));
    expect(Object.keys(r!.effective.permissions)).toEqual(['chat.view']);
  });

  it('reads everything in ONE statement, so grants and revision share a snapshot', async () => {
    const t = await rbacTenant('Spa one statement', [['chat.view', 'branch']]);
    const count = await withTenant(t.tenantId, async (tx) => {
      const spy = spyClientQueries();
      try {
        await loadPermissionInputs(tx, t.lan);
        return spy.calls.length;
      } finally {
        spy.restore();
      }
    });
    expect(count).toBe(1);
  });

  it('with `unless`, an unchanged version reads no user rows, a changed one reads all', async () => {
    const t = await rbacTenant('Spa unless', [['chat.view', 'branch']]);
    const current = await withTenant(t.tenantId, (tx) => loadEffectivePermissions(tx, t.lan));
    const version = { revision: current!.revision, epoch: current!.epoch };
    const [same, count] = await withTenant(t.tenantId, async (tx) => {
      const spy = spyClientQueries();
      try {
        return [await loadEffectivePermissions(tx, t.lan, version), spy.calls.length] as const;
      } finally {
        spy.restore();
      }
    });
    expect(same).toBe(UNCHANGED);
    expect(count).toBe(1);
    for (const other of [
      { ...version, revision: version.revision + 1 },
      { ...version, epoch: `${version.epoch}1` },
    ]) {
      const again = await withTenant(t.tenantId, (tx) =>
        loadEffectivePermissions(tx, t.lan, other),
      );
      expect(again).toEqual(current);
    }
    // An unknown user is still unknown when the version differs, and never UNCHANGED otherwise.
    const nobody = await withTenant(t.tenantId, (tx) =>
      loadEffectivePermissions(tx, uuidv7(), { ...version, revision: 0 }),
    );
    expect(nobody).toBeUndefined();
  });

  it('a committed grant change is read together with its new revision', async () => {
    const t = await rbacTenant('Spa change', [['chat.view', 'branch']]);
    const before = await withTenant(t.tenantId, (tx) => loadEffectivePermissions(tx, t.lan));
    await withTenant(t.tenantId, (tx) =>
      tx
        .update(rolePermissions)
        .set({ scope: 'all' })
        .where(
          and(eq(rolePermissions.roleId, t.role), eq(rolePermissions.permissionKey, 'chat.view')),
        ),
    );
    const after = await withTenant(t.tenantId, (tx) => loadEffectivePermissions(tx, t.lan));
    expect(after!.revision).not.toBe(before!.revision);
    expect(after!.revision).toBe(await storedRevision(t.tenantId));
    expect(scopeOf(after!.effective, 'chat.view')?.all).toBe(true);
  });

  it('an id that is not a UUID, or unknown in the tenant, is no user', async () => {
    const t = await rbacTenant('Spa unknown', []);
    const result = await withTenant(t.tenantId, async (tx) => [
      await loadPermissionInputs(tx, 'not-a-uuid'),
      await loadPermissionInputs(tx, uuidv7()),
    ]);
    expect(result).toEqual([undefined, undefined]);
  });

  it('one malformed stored branch id is ignored alone; everything else is still computed', async () => {
    // A uuid Postgres accepts but z.uuid() (RFC 9562) refuses: version nibble 0.
    const t = await rbacTenant('Spa bad branch', [
      ['chat.view', 'branch'],
      ['customer.view', 'assigned'],
    ]);
    const bad = nonRfc();
    const chain = uuidv7();
    await withTenant(t.tenantId, async (tx) => {
      await tx.insert(branches).values({ id: bad, tenantId: t.tenantId, name: 'CS lỗi' });
      await addUser(tx, t.tenantId, chain, 'active');
      await tx.insert(userBranchRoles).values([
        { tenantId: t.tenantId, userId: t.lan, branchId: bad, roleId: t.role },
        { tenantId: t.tenantId, userId: chain, branchId: null, roleId: t.role },
      ]);
    });
    const [lan, wide, unknown] = await withTenant(t.tenantId, async (tx) => [
      await loadEffectivePermissions(tx, t.lan),
      await loadEffectivePermissions(tx, chain),
      await loadEffectivePermissions(tx, uuidv7()),
    ]);
    expect(lan!.effective.permissions).toEqual({
      'chat.view': { all: false, branchIds: [t.b1], assigned: false, own: false },
      'customer.view': { all: false, branchIds: [], assigned: true, own: false },
    });
    expect(scopeOf(wide!.effective, 'chat.view')?.branchIds).toEqual([t.b1, t.b2]);
    expect(unknown).toBeUndefined();
  });

  it('a user whose id is a Postgres uuid but not RFC 9562 still gets their permissions', async () => {
    const t = await rbacTenant('Spa odd user id', [['chat.view', 'all']]);
    const odd = nonRfc();
    await withTenant(t.tenantId, async (tx) => {
      await addUser(tx, t.tenantId, odd, 'active');
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: t.tenantId, userId: odd, branchId: t.b1, roleId: t.role });
    });
    const r = await withTenant(t.tenantId, (tx) => loadEffectivePermissions(tx, odd));
    expect(scopeOf(r!.effective, 'chat.view')?.all).toBe(true);
  });

  it('malformed items are dropped one by one; only a malformed row throws', async () => {
    const good = {
      revision: '7',
      epoch: '16384:1730000000000000',
      fresh: false,
      userStatus: 'active',
      assignments: [],
      activeBranchIds: [],
    };
    const role = { id: uuidv7(), systemKey: null, grants: [] };
    const fakeTx = (row: unknown) =>
      ({
        execute: () => Promise.resolve({ rows: row === undefined ? [] : [row] }),
      }) as unknown as Tx;
    const branchId = uuidv7();
    const items = await loadPermissionInputs(
      fakeTx({
        ...good,
        assignments: [
          { branch: null, role: { ...role, systemKey: 'boss' } }, // unknown system role
          { branch: { id: 7, status: 'active' }, role }, // branch id not a string
          { branch: null, role: { ...role, id: null } }, // role id missing
          'junk',
          {
            branch: { id: branchId, status: 'active' },
            role: { ...role, grants: [{ permission: 'chat.view', scope: 'all' }, { scope: 1 }, 2] },
          },
        ],
        activeBranchIds: [branchId, 3, null],
      }),
      uuidv7(),
    );
    expect(items).toEqual({
      revision: 7,
      epoch: '16384:1730000000000000',
      userStatus: 'active',
      assignments: [
        {
          branch: { id: branchId, status: 'active' },
          role: { ...role, grants: [{ permission: 'chat.view', scope: 'all' }] },
        },
      ],
      activeBranchIds: [branchId],
    });
    // An unknown user is undefined before anything else is parsed.
    expect(
      await loadPermissionInputs(fakeTx({ ...good, userStatus: null, revision: 'x' }), uuidv7()),
    ).toBeUndefined();
    const bad = [
      { ...good, revision: 'x' },
      { ...good, revision: '-1' },
      { ...good, epoch: 'x' },
      { ...good, fresh: 'no' },
      { ...good, userStatus: 1 },
      { ...good, assignments: {} },
      { ...good, activeBranchIds: null },
      { ...good, extra: true },
      undefined,
    ];
    for (const row of bad) {
      const error = await loadPermissionInputs(fakeTx(row), uuidv7()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PermissionInputsError);
      expect((error as PermissionInputsError).code).toBe('PERMISSION_INPUTS_INVALID');
    }
  });

  it('needs the tenant transaction: the statement fails without app.tenant_id', async () => {
    // The same transaction with its tenant cleared: the strict current_setting fails (22P02),
    // never an empty or foreign snapshot. withTenant then rolls back (aborted / tampered).
    const t = await rbacTenant('Spa no context', []);
    let inner: unknown;
    const outer = await withTenant(t.tenantId, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
      inner = await loadPermissionInputs(tx, t.lan).catch((e: unknown) => e);
    }).catch((e: unknown) => e);
    expect(errorSqlState(inner)).toBe('22P02');
    expect(outer).toBeInstanceOf(Error);
  });

  it('without app.tenant_id a malformed or unknown id fails too, never reads as no user', async () => {
    const t = await rbacTenant('Spa no context id', []);
    for (const id of ['not-a-uuid', uuidv7()]) {
      let inner: unknown;
      await withTenant(t.tenantId, async (tx) => {
        await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
        inner = await loadPermissionInputs(tx, id).catch((e: unknown) => e);
      }).catch(() => undefined);
      expect(errorSqlState(inner)).toBe('22P02');
    }
  });
});
