// POST /api/roles (S1-14e) over HTTP: the four authorization cases, the anti-escalation table
// through the API, name collision, cross-tenant source, visibility of the new role (list, detail,
// staff assignment), audit content and strict body parsing.
import { roleListResponseSchema, roleSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  bindHost,
  codeOf,
  json,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOST = 'rc-a.spa.localhost';
type Who = Awaited<ReturnType<typeof signedIn>>;
let server: Server;
let tid = '';
let b1 = '';
let owner: Who, manager: Who, sale: Who;
let sys: Awaited<ReturnType<typeof seedSystemRoles>>;
let exporterId = '';
let foreignRoleId = '';

const post = (body: unknown, token?: string) =>
  send(server.port, 'POST', `${HOST}:${server.port}`, '/roles', {
    body: JSON.stringify(body),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const get = (path: string, who: Who) =>
  send(server.port, 'GET', `${HOST}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${who.token}`]],
  });
const created = (reply: { status: number; text: string }) => roleSchema.parse(json(reply.text));
const auditOf = (id: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT action, actor_id AS "actorId", after FROM audit_logs WHERE object_id = ${id}`,
    );
    return r.rows as { action: string; actorId: string; after: Record<string, unknown> }[];
  });
const roleCount = () =>
  withTenant(tid, async (tx) => (await tx.select({ id: roles.id }).from(roles)).length);

beforeAll(async () => {
  tid = await createTestTenant('Spa role create A');
  const fid = await createTestTenant('Spa role create F');
  bindHost(HOST, tid);
  [owner, manager, sale] = (await Promise.all(
    ['Chu', 'Quan ly', 'Le tan'].map((n) => signedIn(tid, n)),
  )) as [Who, Who, Who];
  [b1, exporterId, foreignRoleId] = [uuidv7(), uuidv7(), uuidv7()];
  sys = await withTenant(tid, async (tx) => {
    const s = await seedSystemRoles(tx, tid);
    await tx.insert(branches).values({ id: b1, tenantId: tid, name: 'CS1' });
    await tx.insert(userBranchRoles).values([
      { tenantId: tid, userId: owner.userId, branchId: null, roleId: s.owner },
      { tenantId: tid, userId: manager.userId, branchId: b1, roleId: s.manager },
      { tenantId: tid, userId: sale.userId, branchId: b1, roleId: s.sale },
    ]);
    await tx.insert(roles).values({ id: exporterId, tenantId: tid, name: 'Exporter' });
    await tx.insert(rolePermissions).values([
      { tenantId: tid, roleId: exporterId, permissionKey: 'chat.view', scope: 'branch' },
      { tenantId: tid, roleId: exporterId, permissionKey: 'customer.export', scope: 'all' },
    ]);
    return s;
  });
  await withTenant(fid, async (tx) => {
    await tx.insert(roles).values({ id: foreignRoleId, tenantId: fid, name: 'Chi cua F' });
  });
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('POST /api/roles', () => {
  it('four cases: 401, 403 without role.manage, 201 branch-scoped manager, 201 owner', async () => {
    const body = { name: 'Tu van', grants: [{ permission: 'customer.view', scope: 'branch' }] };
    expect(codeOf(await post(body))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await post(body, sale.token))).toBe('403 PERMISSION_DENIED');
    const mine = await post(body, manager.token);
    expect([mine.status, mine.headers['cache-control']]).toEqual([201, 'no-store']);
    expect(created(mine)).toMatchObject({
      name: 'Tu van',
      isSystem: false,
      systemKey: null,
      basedOnRoleId: null,
      version: 1,
      grants: [{ permission: 'customer.view', scope: 'branch' }],
    });
    const all = await post(
      { name: 'Bao cao', grants: [{ permission: 'report.view', scope: 'all' }] },
      owner.token,
    );
    expect(all.status).toBe(201);
  });

  it('anti-escalation table: nothing is created on a refusal', async () => {
    const before = await roleCount();
    const cases: [string, unknown, string][] = [
      [
        'scope above the caller own',
        // S15-06a: the manager holds customer.* at all (ADR 0003 M6); appointment.view stays branch.
        { name: 'E1', grants: [{ permission: 'appointment.view', scope: 'all' }] },
        '403 ROLE_ESCALATION',
      ],
      [
        'permission the caller lacks',
        { name: 'E2', grants: [{ permission: 'customer.export', scope: 'all' }] },
        '403 ROLE_ESCALATION',
      ],
      [
        'owner-only permission',
        { name: 'E3', grants: [{ permission: 'channel.connect', scope: 'all' }] },
        '422 INVALID_GRANT',
      ],
      ['clone owner', { name: 'E4', basedOnRoleId: sys.owner }, '403 SYSTEM_ROLE_IMMUTABLE'],
      [
        'clone grants the caller lacks',
        { name: 'E5', basedOnRoleId: exporterId },
        '403 ROLE_ESCALATION',
      ],
      ['clone of another tenant', { name: 'E6', basedOnRoleId: foreignRoleId }, '404 NOT_FOUND'],
      ['clone of nothing', { name: 'E7', basedOnRoleId: uuidv7() }, '404 NOT_FOUND'],
    ];
    for (const [label, body, expected] of cases) {
      expect(codeOf(await post(body, manager.token)), label).toBe(expected);
    }
    // Even the owner cannot clone the owner role.
    expect(codeOf(await post({ name: 'E8', basedOnRoleId: sys.owner }, owner.token))).toBe(
      '403 SYSTEM_ROLE_IMMUTABLE',
    );
    expect(await roleCount()).toBe(before);
  });

  it('chat.send above chat.view (or without it) is 422 INVALID_GRANT, even for the owner; nothing is created', async () => {
    const before = await roleCount();
    const g = (permission: string, scope: string) => ({ permission, scope });
    const cases: [string, unknown[]][] = [
      ['send branch over view assigned', [g('chat.send', 'branch'), g('chat.view', 'assigned')]],
      ['send without view', [g('chat.send', 'assigned')]],
      [
        'branch view does not cover assigned send',
        [g('chat.send', 'assigned'), g('chat.view', 'branch')],
      ],
      ['queue is not view', [g('chat.send', 'branch'), g('chat.queue', 'branch')]],
    ];
    for (const [label, grants] of cases) {
      for (const who of [owner, manager]) {
        expect(codeOf(await post({ name: `S ${label}`, grants }, who.token)), label).toBe(
          '422 INVALID_GRANT',
        );
      }
    }
    expect(await roleCount()).toBe(before);
    // Within chat.view it is accepted.
    const fine = await post(
      { name: 'Gui trong pham vi', grants: [g('chat.send', 'branch'), g('chat.view', 'branch')] },
      manager.token,
    );
    expect(fine.status).toBe(201);
  });

  it('clones copy the source grants, explicit grants replace them; the source is untouched', async () => {
    const copied = created(await post({ name: 'Sale 2', basedOnRoleId: sys.sale }, manager.token));
    const source = roleSchema.parse(json((await get(`/roles/${sys.sale}`, manager)).text));
    expect(copied.basedOnRoleId).toBe(sys.sale);
    expect(copied.grants).toEqual(source.grants);
    expect(source).toMatchObject({ isSystem: true, version: 1 });
    // The owner clones a role the manager could not: explicit grants replace the dangerous ones.
    const lowered = created(
      await post(
        {
          name: 'Exporter lite',
          basedOnRoleId: exporterId,
          grants: [{ permission: 'chat.view', scope: 'branch' }],
        },
        manager.token,
      ),
    );
    expect(lowered.grants).toEqual([{ permission: 'chat.view', scope: 'branch' }]);
    const full = created(
      await post({ name: 'Exporter 2', basedOnRoleId: exporterId }, owner.token),
    );
    expect(full.grants.map((g) => g.permission).sort()).toEqual(['chat.view', 'customer.export']);
  });

  it('name collision is 409 ROLE_NAME_TAKEN, case-insensitive, with no partial role', async () => {
    const body = { name: 'Duy nhat', grants: [{ permission: 'chat.view', scope: 'branch' }] };
    expect((await post(body, owner.token)).status).toBe(201);
    const before = await roleCount();
    for (const name of ['Duy nhat', 'DUY NHAT', 'Exporter']) {
      expect(codeOf(await post({ ...body, name }, owner.token))).toBe('409 ROLE_NAME_TAKEN');
    }
    expect(await roleCount()).toBe(before);
  });

  it('the new role is listed, readable and assignable to staff by an authorized actor', async () => {
    const role = created(
      await post(
        { name: 'Tro ly', grants: [{ permission: 'customer.view', scope: 'branch' }] },
        manager.token,
      ),
    );
    const page = roleListResponseSchema.parse(json((await get('/roles?limit=100', owner)).text));
    expect(page.items.find((r) => r.id === role.id)).toMatchObject({ name: 'Tro ly', version: 1 });
    expect(roleSchema.parse(json((await get(`/roles/${role.id}`, manager)).text))).toEqual(role);
    const staffId = uuidv7();
    await withTenant(tid, async (tx) => {
      await tx.insert(users).values({
        id: staffId,
        tenantId: tid,
        fullName: 'Nhan vien moi',
        phoneE164: '+84977300001',
        email: 'rc-1@spa.vn',
        status: 'active',
      });
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tid, userId: staffId, branchId: b1, roleId: sys.sale });
    });
    const assign = await send(
      server.port,
      'PUT',
      `${HOST}:${server.port}`,
      `/users/${staffId}/branch-roles`,
      {
        body: JSON.stringify({ assignments: [{ branchId: b1, roleId: role.id }] }),
        lines: [['authorization', `Bearer ${manager.token}`]],
      },
    );
    expect(assign.status).toBe(200);
    expect(JSON.stringify(role)).not.toContain(manager.userId);
  });

  it('audits role.created with ids and the closed grant list, never the name', async () => {
    const role = created(
      await post(
        {
          name: 'Bi mat ten',
          basedOnRoleId: sys.sale,
          grants: [{ permission: 'chat.view', scope: 'branch' }],
        },
        manager.token,
      ),
    );
    const log = await auditOf(role.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'role.created', actorId: manager.userId });
    expect(log[0]!.after).toEqual({
      name: 'changed',
      permissions: [{ permission: 'chat.view', scope: 'branch' }],
      basedOnRoleId: sys.sale,
    });
    expect(JSON.stringify(log)).not.toContain('Bi mat ten');
  });

  it('strict body: unknown keys, identity fields, bad names and grants are 400', async () => {
    const before = await roleCount();
    const g = [{ permission: 'chat.view', scope: 'branch' }];
    const bad: unknown[] = [
      {},
      { name: 'X' },
      { grants: g },
      { name: 'X', grants: g, tenantId: tid },
      { name: 'X', grants: g, createdBy: owner.userId },
      { name: 'X', grants: g, systemKey: 'owner' },
      { name: 'X', grants: g, isSystem: true },
      { name: '   ', grants: g },
      { name: 'X', grants: [{ permission: 'nope.view', scope: 'all' }] },
      { name: 'X', grants: [{ permission: 'chat.view', scope: 'everything' }] },
      { name: 'X', grants: [{ permission: 'chat.assign', scope: 'own' }] }, // scope the permission lacks
      { name: 'X', grants: [g[0], g[0]] },
      { name: 'X', basedOnRoleId: 'not-a-uuid' },
      'text',
      [],
    ];
    for (const body of bad) {
      expect(codeOf(await post(body, owner.token)), JSON.stringify(body)).toBe('400 BAD_REQUEST');
    }
    expect(await roleCount()).toBe(before);
  });
});
