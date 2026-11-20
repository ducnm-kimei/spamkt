// S5-05a: real HTTP, tenant RLS, current scoped permissions, atomic template/audit writes.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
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

type Key = 'owner' | 'manager' | 'none' | 'own' | 'chainOwn' | 'revoked' | 'foreign';
type Template = {
  id: string;
  branchId: string;
  name: string;
  status: 'active' | 'archived';
  version: number;
  segments: { startsLocal: string; endsLocal: string }[];
};
let server: Server;
let tenant: string;
let otherTenant: string;
let A: string;
let B: string;
let off: string;
let revokedRole: string;
let actors: Record<Key, SignedIn>;
const HOST = { a: `st-${uuidv7()}.spa.localhost`, b: `st-b-${uuidv7()}.spa.localhost` };
const segments = [{ startsLocal: '08:00', endsLocal: '12:00' }];
const path = (branch: string) => `/branches/${branch}/shift-templates`;
const call = (key: Key, method: string, url: string, body?: unknown) =>
  send(server.port, method, `${key === 'foreign' ? HOST.b : HOST.a}:${server.port}`, url, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const create = async (branch = A, name = `Mẫu ${uuidv7()}`) => {
  const r = await call('owner', 'POST', path(branch), { name, segments });
  expect(r.status, r.text).toBe(201);
  return json(r.text) as Template;
};
const putBody = (t: Template, extra: Record<string, unknown> = {}) => ({
  version: t.version,
  name: t.name,
  status: t.status,
  segments: t.segments,
  ...extra,
});
const audits = (id: string) =>
  withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute<{ after: Record<string, unknown> }>(sql`SELECT after FROM audit_logs
    WHERE action = 'shift_template.changed' AND object_id = ${id}::uuid ORDER BY created_at, id`)
      ).rows,
  );
const freshBranch = async () => {
  const id = uuidv7();
  await withTenant(tenant, (tx) =>
    tx.insert(branches).values({ id, tenantId: tenant, name: `Fresh ${id}` }),
  );
  return id;
};

beforeAll(async () => {
  [tenant, otherTenant] = [await createTestTenant(), await createTestTenant()];
  const keys: Key[] = ['owner', 'manager', 'none', 'own', 'chainOwn', 'revoked', 'foreign'];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys)
    entries.push([key, await signedIn(key === 'foreign' ? otherTenant : tenant, `Staff ${key}`)]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B, off, revokedRole] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
      { id: off, tenantId: tenant, name: 'Archived', status: 'archived', archivedAt: new Date() },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    const ownRole = uuidv7();
    await tx.insert(roles).values([
      { id: ownRole, tenantId: tenant, name: `Own ${ownRole}` },
      { id: revokedRole, tenantId: tenant, name: `Revoked ${revokedRole}` },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId: tenant, roleId: ownRole, permissionKey: 'shift.view', scope: 'own' },
      { tenantId: tenant, roleId: revokedRole, permissionKey: 'shift.view', scope: 'branch' },
      { tenantId: tenant, roleId: revokedRole, permissionKey: 'shift.manage', scope: 'branch' },
    ]);
    for (const [key, roleId, branchId] of [
      ['owner', ids.owner, null],
      ['manager', ids.manager, A],
      ['own', ownRole, A],
      ['chainOwn', ownRole, null],
      ['revoked', revokedRole, A],
    ] as const)
      await tx.insert(userBranchRoles).values({
        tenantId: tenant,
        userId: actors[key].userId,
        roleId,
        branchId,
      });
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
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('shift templates HTTP', () => {
  const routes = [
    ['GET', ''],
    ['POST', ''],
    ['PUT', '/template'],
    ['POST', '/suggested'],
  ] as const;
  it.each(routes)(
    '%s %s checks permission, branch scope and tenant before parsing',
    async (method, suffix) => {
      const t = await create();
      const end = suffix === '/template' ? `/${t.id}` : suffix;
      const body =
        method === 'PUT' ? putBody(t) : suffix === '/suggested' ? {} : { name: uuidv7(), segments };
      const anonymous = await send(server.port, method, `${HOST.a}:${server.port}`, path(A) + end, {
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      });
      expect(anonymous.status, anonymous.text).toBe(401);
      expect(codeOf(await call('none', method, path(A) + end, body))).toBe('403 PERMISSION_DENIED');
      for (const branch of [B, off, uuidv7(), 'not-a-uuid'])
        expect(codeOf(await call('manager', method, path(branch) + end, { invalid: true }))).toBe(
          '404 NOT_FOUND',
        );
      expect(codeOf(await call('foreign', method, path(A) + end, body))).toBe('404 NOT_FOUND');
      expect(codeOf(await call('owner', method, path('bad') + end, body))).toBe('404 NOT_FOUND');
      const allowed = await call('manager', method, path(A) + end, body);
      expect([200, 201], allowed.text).toContain(allowed.status);
      expect(allowed.headers['cache-control']).toBe('no-store');
    },
  );

  it.each(routes)(
    '%s %s immediately rejects a revoked grant with the same token',
    async (method, suffix) => {
      const t = await create();
      const url = path(A) + (suffix === '/template' ? `/${t.id}` : suffix);
      const grants = [
        { permission: 'shift.view', scope: 'branch' },
        { permission: 'shift.manage', scope: 'branch' },
      ];
      const role = await call('owner', 'GET', `/roles/${revokedRole}`);
      expect(role.status, role.text).toBe(200);
      const grant = await call('owner', 'PATCH', `/roles/${revokedRole}`, {
        version: json(role.text).version,
        grants,
      });
      expect(grant.status, grant.text).toBe(200);
      const b =
        method === 'PUT' ? putBody(t) : suffix === '/suggested' ? {} : { name: uuidv7(), segments };
      const warm = await call('revoked', method, url, b);
      expect([200, 201], warm.text).toContain(warm.status);
      const revoke = await call('owner', 'PATCH', `/roles/${revokedRole}`, {
        version: json(grant.text).version,
        grants: [],
      });
      expect(revoke.status, revoke.text).toBe(200);
      expect(codeOf(await call('revoked', method, url, b))).toBe('403 PERMISSION_DENIED');
    },
  );

  it('lists empty branches as suggestable, keeps segment order and rejects case-insensitive duplicates', async () => {
    const branch = await freshBranch();
    expect(json((await call('owner', 'GET', path(branch))).text)).toEqual({
      items: [],
      suggestable: true,
    });
    const t = await create(branch, 'Sáng');
    expect(t).toMatchObject({
      branchId: branch,
      name: 'Sáng',
      version: 1,
      status: 'active',
      segments,
    });
    const listing = await call('owner', 'GET', path(branch));
    expect(json(listing.text)).toMatchObject({
      suggestable: false,
      items: [{ id: t.id, name: t.name, segments }],
    });
    expect(codeOf(await call('owner', 'POST', path(branch), { name: 'sáng', segments }))).toBe(
      '409 TEMPLATE_NAME_TAKEN',
    );
    expect(await audits(t.id)).toHaveLength(1);
    expect((await audits(t.id))[0]!.after).toEqual({
      branchId: branch,
      fieldCodes: ['name', 'status', 'segments'],
      segmentCount: 1,
    });
    expect(JSON.stringify(await audits(t.id))).not.toContain('Sáng');
  });

  it('checks version, updates once, and leaves unchanged PUT unaudited', async () => {
    const t = await create();
    const url = `${path(A)}/${t.id}`;
    expect((await call('owner', 'PUT', url, putBody(t))).status).toBe(200);
    expect(await audits(t.id)).toHaveLength(1);
    const changedSegments = [segments[0]!, { startsLocal: '13:00', endsLocal: '17:00' }];
    const changed = await call(
      'owner',
      'PUT',
      url,
      putBody(t, { name: 'Updated', segments: changedSegments }),
    );
    expect(changed.status, changed.text).toBe(200);
    expect(json(changed.text)).toMatchObject({ version: 2, segments: changedSegments });
    expect(codeOf(await call('owner', 'PUT', url, putBody(t)))).toBe('409 VERSION_CONFLICT');
    expect((await audits(t.id))[1]!.after).toEqual({
      branchId: A,
      fieldCodes: ['name', 'segments'],
      segmentCount: 2,
    });
    for (const id of [uuidv7(), 'bad'])
      expect(codeOf(await call('owner', 'PUT', `${path(A)}/${id}`, putBody(t)))).toBe(
        '404 NOT_FOUND',
      );
    expect(codeOf(await call('owner', 'PUT', `${path(B)}/${t.id}`, putBody(t)))).toBe(
      '404 NOT_FOUND',
    );
  });

  it('archives a referenced template without changing shifts, freezes archived content, and restores', async () => {
    const t = await create();
    const shiftId = uuidv7();
    await withTenant(tenant, async (tx) => {
      await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES (${tenant}::uuid, ${A}::uuid, ${actors.own.userId}::uuid) ON CONFLICT DO NOTHING`);
      await tx.execute(sql`INSERT INTO shifts (id, tenant_id, branch_id, user_id, template_id,
        work_date, starts_at, ends_at, created_by) VALUES (${shiftId}::uuid, ${tenant}::uuid,
        ${A}::uuid, ${actors.own.userId}::uuid, ${t.id}::uuid, '2026-12-01',
        '2026-12-01T01:00:00Z', '2026-12-01T05:00:00Z', ${actors.owner.userId}::uuid)`);
    });
    const url = `${path(A)}/${t.id}`;
    const archive = await call('owner', 'PUT', url, putBody(t, { status: 'archived' }));
    expect(archive.status, archive.text).toBe(200);
    const archived = json(archive.text) as Template;
    for (const extra of [
      { name: 'No rename' },
      { segments: [{ startsLocal: '09:00', endsLocal: '10:00' }] },
    ])
      expect(codeOf(await call('owner', 'PUT', url, putBody(archived, extra)))).toBe(
        '422 TEMPLATE_ARCHIVED',
      );
    expect((await call('owner', 'PUT', url, putBody(archived))).status).toBe(200);
    const restore = await call('owner', 'PUT', url, putBody(archived, { status: 'active' }));
    expect(restore.status, restore.text).toBe(200);
    expect(json(restore.text).version).toBe(3);
    const rows = await withTenant(
      tenant,
      async (tx) =>
        (
          await tx.execute(sql`SELECT
      extract(epoch FROM starts_at)::int AS starts, extract(epoch FROM ends_at)::int AS ends,
      template_id::text FROM shifts WHERE id = ${shiftId}::uuid`)
        ).rows,
    );
    expect(rows).toEqual([
      {
        starts: Date.parse('2026-12-01T01:00:00Z') / 1000,
        ends: Date.parse('2026-12-01T05:00:00Z') / 1000,
        template_id: t.id,
      },
    ]);
  });

  it('rejects duplicate names on rename and restore without changing versions or audit', async () => {
    const branch = await freshBranch();
    const first = await create(branch, 'Sáng');
    const second = await create(branch, 'Chiều');
    const secondUrl = `${path(branch)}/${second.id}`;
    expect(codeOf(await call('owner', 'PUT', secondUrl, putBody(second, { name: 'sáng' })))).toBe(
      '409 TEMPLATE_NAME_TAKEN',
    );
    expect(await audits(second.id)).toHaveLength(1);
    const archivedReply = await call(
      'owner',
      'PUT',
      `${path(branch)}/${first.id}`,
      putBody(first, { status: 'archived' }),
    );
    expect(archivedReply.status, archivedReply.text).toBe(200);
    await create(branch, 'sáng');
    const archived = json(archivedReply.text) as Template;
    expect(
      codeOf(
        await call(
          'owner',
          'PUT',
          `${path(branch)}/${first.id}`,
          putBody(archived, { status: 'active' }),
        ),
      ),
    ).toBe('409 TEMPLATE_NAME_TAKEN');
    expect(await audits(first.id)).toHaveLength(2);
  });

  it('serializes concurrent PUTs so one stale writer gets VERSION_CONFLICT', async () => {
    const t = await create();
    const replies = await Promise.all(
      ['First', 'Second'].map((name) =>
        call('owner', 'PUT', `${path(A)}/${t.id}`, putBody(t, { name: `${name} ${t.id}` })),
      ),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(codeOf(replies.find((r) => r.status === 409)!)).toBe('409 VERSION_CONFLICT');
    expect(json(replies.find((r) => r.status === 200)!.text).version).toBe(2);
    expect(await audits(t.id)).toHaveLength(2);
  });

  it('seeds suggestions once, including concurrent requests, and never reseeds archived-only branches', async () => {
    const branch = await freshBranch();
    const results = await Promise.all([
      call('owner', 'POST', `${path(branch)}/suggested`, {}),
      call('owner', 'POST', `${path(branch)}/suggested`, {}),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    const first = json(results.find((r) => r.status === 201)!.text).created as Template[];
    expect(first.map((t) => t.name)).toEqual(['Sáng', 'Chiều', 'Tối', 'Full']);
    for (const t of first) expect(await audits(t.id)).toHaveLength(1);
    const again = await call('owner', 'POST', `${path(branch)}/suggested`, {});
    expect(again.status).toBe(200);
    expect(json(again.text)).toEqual({ created: [] });
    const archivedBranch = await freshBranch();
    const t = await create(archivedBranch);
    expect(
      (
        await call(
          'owner',
          'PUT',
          `${path(archivedBranch)}/${t.id}`,
          putBody(t, { status: 'archived' }),
        )
      ).status,
    ).toBe(200);
    expect(json((await call('owner', 'GET', path(archivedBranch))).text).suggestable).toBe(false);
    expect(
      json((await call('owner', 'POST', `${path(archivedBranch)}/suggested`, {})).text),
    ).toEqual({ created: [] });
  });

  it('warns but persists segments outside all configured opening days; no hours means no warning', async () => {
    const branch = await freshBranch();
    const noHours = await call('owner', 'POST', path(branch), { name: 'No hours', segments });
    expect(json(noHours.text).warnings).toEqual([]);
    await withTenant(tenant, async (tx) => {
      await tx.execute(
        sql`INSERT INTO branch_booking_settings (tenant_id, branch_id) VALUES (${tenant}::uuid, ${branch}::uuid)`,
      );
      await tx.execute(sql`INSERT INTO branch_opening_hours (tenant_id, branch_id, weekday, opens_at, closes_at)
        VALUES (${tenant}::uuid, ${branch}::uuid, 1, '09:00', '17:00'),
          (${tenant}::uuid, ${branch}::uuid, 2, '08:00', '12:00')`);
    });
    const r = await call('owner', 'POST', path(branch), {
      name: 'Outside',
      segments: [segments[0]!, { startsLocal: '18:00', endsLocal: '20:00' }],
    });
    expect(r.status, r.text).toBe(201);
    expect(json(r.text).warnings).toEqual([{ code: 'OUTSIDE_OPENING_HOURS', position: 2 }]);
    const list = json((await call('owner', 'GET', path(branch))).text).items as Template[];
    expect(list.some((t) => t.id === json(r.text).id)).toBe(true);
  });

  it('supports own view at role branches or chain-wide, and refuses writes', async () => {
    expect((await call('own', 'GET', path(A.toUpperCase()))).status).toBe(200);
    expect(codeOf(await call('own', 'GET', path(B)))).toBe('404 NOT_FOUND');
    expect((await call('chainOwn', 'GET', path(B))).status).toBe(200);
    expect(codeOf(await call('own', 'POST', path(A), { name: 'Denied', segments }))).toBe(
      '403 PERMISSION_DENIED',
    );
  });

  it.each(['branch', 'chain'] as const)(
    'does not extend own shift.view through a %s chat-only role',
    async (location) => {
      const roleId = uuidv7();
      await withTenant(tenant, async (tx) => {
        await tx.insert(roles).values({ id: roleId, tenantId: tenant, name: `Chat ${roleId}` });
        await tx.insert(rolePermissions).values({
          tenantId: tenant,
          roleId,
          permissionKey: 'chat.view',
          scope: 'branch',
        });
        await tx.insert(userBranchRoles).values({
          tenantId: tenant,
          userId: actors.own.userId,
          roleId,
          branchId: location === 'branch' ? B : null,
        });
      });
      try {
        expect((await call('own', 'GET', path(A))).status).toBe(200);
        expect(codeOf(await call('own', 'GET', path(B)))).toBe('404 NOT_FOUND');
      } finally {
        await withTenant(tenant, (tx) =>
          tx.execute(sql`DELETE FROM user_branch_roles
            WHERE user_id = ${actors.own.userId}::uuid AND role_id = ${roleId}::uuid`),
        );
      }
    },
  );

  it('rejects invalid bodies without changing templates or audit', async () => {
    const branch = await freshBranch();
    const t = await create(branch);
    for (const extra of [
      { name: '\u0000' },
      { segments: [] },
      { segments: [segments[0], { startsLocal: '11:55', endsLocal: '13:00' }] },
      { tenantId: otherTenant },
    ]) {
      expect(
        codeOf(await call('owner', 'POST', path(branch), { name: 'Bad', segments, ...extra })),
      ).toBe('400 BAD_REQUEST');
      expect(codeOf(await call('owner', 'PUT', `${path(branch)}/${t.id}`, putBody(t, extra)))).toBe(
        '400 BAD_REQUEST',
      );
    }
    expect(await audits(t.id)).toHaveLength(1);
    expect(json((await call('owner', 'GET', path(branch))).text).items).toHaveLength(1);
  });
});
