// S5-13p: shift list returns the branch roster (names only) under shift.view and its scope.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'manager' | 'none' | 'own' | 'revoked' | 'foreign';
type Roster = { userId: string; displayName: string; isDoctor: boolean; isPerformer: boolean };
let server: Server;
let tenant: string;
let otherTenant: string;
let A: string;
let B: string;
let C: string;
let revokedRole: string;
let scheduledInactive: string;
let lastBulk: string;
let actors: Record<Key, SignedIn>;
let ineligible: string[];
const HOST = { a: `sr-${uuidv7()}.spa.localhost`, b: `sr-b-${uuidv7()}.spa.localhost` };
const NAMES: Record<'owner' | 'manager' | 'own', string> = {
  manager: 'Alpha',
  owner: 'Bravo',
  own: 'Charlie',
};
const url = (branch: string) => `/branches/${branch}/shifts?from=2026-12-07&to=2026-12-13`;
const call = (key: Key, path: string) =>
  send(server.port, 'GET', `${key === 'foreign' ? HOST.b : HOST.a}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
  });
const patch = (path: string, body: unknown) =>
  send(server.port, body === null ? 'GET' : 'PATCH', `${HOST.a}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors.owner.token}`]],
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
const setup = (userId: string, branchId: string, isDoctor = false, status = 'active') =>
  sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id, is_doctor, status)
    VALUES (${tenant}::uuid, ${branchId}::uuid, ${userId}::uuid, ${isDoctor}, ${status})`;

beforeAll(async () => {
  [tenant, otherTenant] = [await createTestTenant(), await createTestTenant()];
  const keys: Key[] = ['owner', 'manager', 'none', 'own', 'revoked', 'foreign'];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys) {
    const name = key in NAMES ? NAMES[key as keyof typeof NAMES] : `Staff ${key}`;
    entries.push([key, await signedIn(key === 'foreign' ? otherTenant : tenant, name)]);
  }
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  const extra = [
    await signedIn(tenant, 'Inactive performer'),
    await signedIn(tenant, 'Inactive user'),
    await signedIn(tenant, 'No role row'),
  ];
  ineligible = extra.map((e) => e.userId);
  [A, B, C] = [uuidv7(), uuidv7(), uuidv7()];
  revokedRole = uuidv7();
  const ownRole = uuidv7();
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
      { id: C, tenantId: tenant, name: 'C' },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    await tx.insert(roles).values([
      { id: ownRole, tenantId: tenant, name: `Own ${ownRole}` },
      { id: revokedRole, tenantId: tenant, name: `Revoked ${revokedRole}` },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId: tenant, roleId: ownRole, permissionKey: 'shift.view', scope: 'own' },
      { tenantId: tenant, roleId: revokedRole, permissionKey: 'shift.view', scope: 'branch' },
    ]);
    const roleRows: [string, string, string | null][] = [
      [actors.owner.userId, ids.owner, null],
      [actors.manager.userId, ids.manager, A],
      [actors.own.userId, ownRole, A],
      [actors.revoked.userId, revokedRole, A],
      [extra[0]!.userId, ids.manager, A],
      [extra[1]!.userId, ids.manager, A],
    ];
    for (const [userId, roleId, branchId] of roleRows)
      await tx.insert(userBranchRoles).values({ tenantId: tenant, userId, roleId, branchId });
    await tx.execute(setup(actors.owner.userId, A, true));
    await tx.execute(setup(actors.manager.userId, A));
    await tx.execute(setup(actors.own.userId, A));
    await tx.execute(setup(extra[0]!.userId, A, false, 'inactive'));
    await tx.execute(setup(extra[1]!.userId, A));
    await tx.execute(setup(extra[2]!.userId, A));
    await tx.execute(
      sql`UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = ${extra[1]!.userId}::uuid`,
    );
    scheduledInactive = extra[0]!.userId;
    await tx.execute(sql`INSERT INTO shifts (id, tenant_id, branch_id, user_id, work_date,
      starts_at, ends_at, created_by) VALUES (${uuidv7()}::uuid, ${tenant}::uuid, ${A}::uuid,
      ${extra[1]!.userId}::uuid, '2026-12-09', '2026-12-09T01:00:00Z', '2026-12-09T05:00:00Z',
      ${actors.owner.userId}::uuid)`);
    await tx.execute(sql`INSERT INTO shifts (id, tenant_id, branch_id, user_id, work_date,
      starts_at, ends_at, created_by) VALUES (${uuidv7()}::uuid, ${tenant}::uuid, ${A}::uuid,
      ${scheduledInactive}::uuid, '2026-12-08', '2026-12-08T01:00:00Z', '2026-12-08T05:00:00Z',
      ${actors.owner.userId}::uuid)`);
    // Branch C: exactly 201 eligible performers (role manager on branch C).
    for (let i = 0; i < 201; i++) {
      const userId = uuidv7();
      await tx.insert(users).values({
        id: userId,
        tenantId: tenant,
        fullName: `Bulk ${String(i).padStart(3, '0')}`,
        email: `${userId}@spa.vn`,
        status: 'active',
      });
      await tx.insert(userBranchRoles).values({
        tenantId: tenant,
        userId,
        roleId: ids.manager,
        branchId: C,
      });
      await tx.execute(setup(userId, C));
      if (i === 200) {
        lastBulk = userId;
        await tx.execute(sql`INSERT INTO shifts (id, tenant_id, branch_id, user_id, work_date,
          starts_at, ends_at, created_by) VALUES (${uuidv7()}::uuid, ${tenant}::uuid, ${C}::uuid,
          ${userId}::uuid, '2026-12-10', '2026-12-10T01:00:00Z', '2026-12-10T05:00:00Z',
          ${actors.owner.userId}::uuid)`);
      }
    }
  });
  await withTenant(otherTenant, async (tx) => {
    const ids = await seedSystemRoles(tx, otherTenant);
    await tx.insert(userBranchRoles).values({
      tenantId: otherTenant,
      userId: actors.foreign.userId,
      roleId: ids.owner,
      branchId: null,
    });
  });
  const app = await createApp(config, createLogger('silent'), [], {
    tenantResolver: {
      resolve: async (req) =>
        (req.headers.host ?? '').split(':')[0] === HOST.b ? otherTenant : tenant,
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 120_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('shift list roster HTTP', () => {
  it('owner gets branch staff sorted by name with exactly four public keys', async () => {
    const r = await call('owner', url(A));
    expect(r.status, r.text).toBe(200);
    const body = json(r.text) as {
      items: unknown[];
      performers: Roster[];
      performersTruncated: boolean;
    };
    expect(body.performers.map((p) => p.displayName)).toEqual([
      'Alpha',
      'Bravo',
      'Charlie',
      'Inactive performer',
      'Inactive user',
      'Staff revoked',
    ]);
    expect(body.performersTruncated).toBe(false);
    for (const p of body.performers)
      expect(Object.keys(p).sort()).toEqual(['displayName', 'isDoctor', 'isPerformer', 'userId']);
    expect(body.performers.find((p) => p.displayName === 'Bravo')?.isDoctor).toBe(true);
    expect(body.performers.find((p) => p.displayName === 'Alpha')?.isDoctor).toBe(false);
    expect(body.performers.find((p) => p.displayName === 'Inactive user')).toMatchObject({
      userId: ineligible[1],
      isPerformer: false,
    });
    for (const name of ['Inactive performer', 'Staff revoked'])
      expect(body.performers.find((p) => p.displayName === name)?.isPerformer).toBe(false);
    expect(body.performers.find((p) => p.displayName === 'Alpha')?.isPerformer).toBe(true);
    expect(r.text).not.toContain(ineligible[2]!);
  });

  it('keeps staff with inactive performer membership; disabled users need a shift in range', async () => {
    const r = await call('owner', url(A));
    const ids = (json(r.text) as { performers: Roster[] }).performers.map((p) => p.userId);
    expect(ids).toContain(scheduledInactive);
    expect(ids).toContain(ineligible[1]);
    expect(ids).not.toContain(ineligible[2]);
    expect(ids).toHaveLength(6);
    const other = await call('owner', `/branches/${A}/shifts?from=2026-12-14&to=2026-12-20`);
    const later = (json(other.text) as { performers: Roster[] }).performers.map((p) => p.userId);
    expect(later).toHaveLength(5);
    expect(later).toContain(ineligible[0]);
    for (const id of ineligible.slice(1)) expect(later).not.toContain(id);
  });

  it('own scope sees only the caller as performer and in items', async () => {
    const r = await call('own', url(A));
    expect(r.status, r.text).toBe(200);
    const body = json(r.text) as { items: { userId: string }[]; performers: Roster[] };
    expect(body.performers.map((p) => p.userId)).toEqual([actors.own.userId]);
    for (const i of body.items) expect(i.userId).toBe(actors.own.userId);
  });

  it('branch-scoped manager gets 404 for another branch, 403 without shift.view', async () => {
    expect(codeOf(await call('manager', url(B)))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('none', url(A)))).toBe('403 PERMISSION_DENIED');
  });

  it('another tenant gets 404', async () => {
    expect(codeOf(await call('foreign', url(A)))).toBe('404 NOT_FOUND');
  });

  it('a just-revoked grant is rejected with the same token', async () => {
    expect((await call('revoked', url(A))).status).toBe(200);
    const role = await patch(`/roles/${revokedRole}`, null);
    expect(role.status, role.text).toBe(200);
    const revoke = await patch(`/roles/${revokedRole}`, {
      version: json(role.text).version,
      grants: [],
    });
    expect(revoke.status, revoke.text).toBe(200);
    expect(codeOf(await call('revoked', url(A)))).toBe('403 PERMISSION_DENIED');
  });

  it('body has no email, phone or at-sign', async () => {
    const r = await call('owner', url(A));
    expect(r.text).not.toMatch(/@|email|phone|\+84|\b0\d{9}\b/i);
  });

  it('returns 200 with 200 performers when 201 are eligible', async () => {
    const r = await call('owner', url(C));
    expect(r.status, r.text).toBe(200);
    const body = json(r.text) as { performers: Roster[]; performersTruncated: boolean };
    expect(body.performers).toHaveLength(200);
    expect(body.performersTruncated).toBe(true);
    // The alphabetically last name has a shift in range, so it must survive the cut.
    expect(body.performers.map((p) => p.userId)).toContain(lastBulk);
  });
});
