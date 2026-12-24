// S4-05c (US-BKG-01; permissions.md §7.2 item 3, §7.3, §8; CLAUDE.md invariants 1, 2, 3, 8): the
// service catalogue and per-branch services over real HTTP. Catalogue writes need booking.settings
// `all` (a branch manager: 403); reads need booking.settings, appointment.view or
// appointment.create at any scope; per-branch writes need booking.settings over the branch.
// Another tenant's, missing or malformed ids are the same 404. 300 active services at most (two
// concurrent creates at the edge: one wins), names unique in any case among active ones,
// optimistic version, one `service.changed` audit row per change with ids and codes only.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { BOOKING_SERVICE_MAX, type Permission, serviceSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  branches,
  rolePermissions,
  roles,
  services,
  userBranchRoles,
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

type Key = 'owner' | 'mgrA' | 'saleA' | 'settingsA' | 'chatOnly' | 'ownerT2' | 'ownerC';
const MARKER = `Bi mat ${uuidv7().slice(-8)}`;
const logs: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let tc: string;
let A: string;
let B: string;
let F: string;
let actors: Record<Key, SignedIn>;
const hostOf: Record<string, string> = {};
const HOST = {
  a: `svc-${uuidv7()}.spa.localhost`,
  b: `svc-b-${uuidv7()}.spa.localhost`,
  c: `svc-c-${uuidv7()}.spa.localhost`,
};
const tenantOfKey = (key: Key) => (key === 'ownerT2' ? HOST.b : key === 'ownerC' ? HOST.c : HOST.a);

const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(server.port, method, `${tenantOfKey(key)}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const suffix = () => uuidv7().slice(-8);
const body = (extra: Record<string, unknown> = {}) => ({
  name: `Goi ${suffix()}`,
  durationMinutes: 60,
  ...extra,
});
/** A problem body without its request id (the same-404 comparison). */
const problemOf = (text: string) => {
  const b = json(text);
  delete b.requestId;
  return b;
};
async function created(key: Key = 'owner', extra: Record<string, unknown> = {}) {
  const reply = await call(key, 'POST', '/services', body(extra));
  expect(reply.status, reply.text).toBe(201);
  return serviceSchema.parse(json(reply.text));
}
const audits = (tenantId: string, objectId?: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ objectId: string; after: Record<string, unknown> }>(
      sql`SELECT object_id::text AS "objectId", after FROM audit_logs
      WHERE action = 'service.changed'
        AND (${objectId ?? null}::uuid IS NULL OR object_id = ${objectId ?? null}::uuid)
      ORDER BY created_at, id`,
    );
    return rows;
  });

async function customRole(tenantId: string, grants: [Permission, 'all' | 'branch'][]) {
  const id = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(roles).values({ id, tenantId, name: `Vai ${id}` });
    await tx
      .insert(rolePermissions)
      .values(
        grants.map(([permissionKey, scope]) => ({ tenantId, roleId: id, permissionKey, scope })),
      );
  });
  return id;
}

beforeAll(async () => {
  [ta, tb, tc] = [await createTestTenant(), await createTestTenant(), await createTestTenant()];
  Object.assign(hostOf, { [HOST.a]: ta, [HOST.b]: tb, [HOST.c]: tc });
  const keys: Key[] = ['owner', 'mgrA', 'saleA', 'settingsA', 'chatOnly', 'ownerT2', 'ownerC'];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys) {
    const tenant = key === 'ownerT2' ? tb : key === 'ownerC' ? tc : ta;
    entries.push([key, await signedIn(tenant, `Staff ${key}`)]);
  }
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B, F] = [uuidv7(), uuidv7(), uuidv7()];
  await withTenant(ta, (tx) =>
    tx.insert(branches).values([
      { id: A, tenantId: ta, name: 'Branch A' },
      { id: B, tenantId: ta, name: 'Branch B' },
    ]),
  );
  const settingsOnly = await customRole(ta, [['booking.settings', 'branch']]);
  const chatOnly = await customRole(ta, [['chat.view', 'all']]);
  await withTenant(ta, async (tx) => {
    const ids = await seedSystemRoles(tx, ta);
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrA', ids.manager, A],
      ['saleA', ids.sale, A],
      ['settingsA', settingsOnly, A],
      ['chatOnly', chatOnly, null],
    ];
    for (const [key, roleId, branchId] of plan)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: actors[key].userId, roleId, branchId });
  });
  for (const [tenantId, key, branchId] of [
    [tb, 'ownerT2', F],
    [tc, 'ownerC', uuidv7()],
  ] as const) {
    await withTenant(tenantId, async (tx) => {
      await tx.insert(branches).values({ id: branchId, tenantId, name: 'Other' });
      const ids = await seedSystemRoles(tx, tenantId);
      await tx
        .insert(userBranchRoles)
        .values({ tenantId, userId: actors[key].userId, roleId: ids.owner, branchId: null });
    });
  }
  const app = await createApp(
    config,
    createLogger('debug', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hostOf[(req.headers.host ?? '').split(':')[0]!] ?? ta,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('/services catalogue', () => {
  it('four cases: owner writes, readers read, 403 without the permission, 404 outside', async () => {
    const svc = await created('owner', { description: MARKER, category: 'Da' });
    expect(svc).toMatchObject({
      status: 'active',
      version: 1,
      cleanupMinutes: 0,
      imageUrl: null,
      hasImage: false,
    });
    for (const key of ['owner', 'mgrA', 'saleA', 'settingsA'] as const) {
      const reply = await call(key, 'GET', '/services');
      expect(reply.status, `${key} ${reply.text}`).toBe(200);
      // S28-02b: the image fields are present and the object key never leaves the API.
      expect(reply.text).not.toContain('imageKey');
      expect(reply.headers['cache-control']).toBe('no-store');
      const items = (json(reply.text).items as unknown[]).map((i) => serviceSchema.parse(i));
      expect(items.map((i) => i.id)).toContain(svc.id);
    }
    expect(codeOf(await call('chatOnly', 'GET', '/services'))).toBe('403 PERMISSION_DENIED');
    for (const key of ['mgrA', 'saleA', 'settingsA', 'chatOnly'] as const) {
      expect(codeOf(await call(key, 'POST', '/services', body())), key).toBe(
        '403 PERMISSION_DENIED',
      );
      const patch = await call(key, 'PATCH', `/services/${svc.id}`, { version: 1, sortOrder: 3 });
      expect(codeOf(patch), key).toBe('403 PERMISSION_DENIED');
    }
    const ok = await call('owner', 'PATCH', `/services/${svc.id}`, { version: 1, sortOrder: 3 });
    expect(ok.status, ok.text).toBe(200);
    expect(serviceSchema.parse(json(ok.text))).toMatchObject({ sortOrder: 3, version: 2 });
    const foreign = await created('ownerT2');
    const misses = [
      await call('owner', 'PATCH', `/services/${uuidv7()}`, { version: 1, sortOrder: 1 }),
      await call('owner', 'PATCH', '/services/not-a-uuid', { version: 1, sortOrder: 1 }),
      await call('owner', 'PATCH', `/services/${foreign.id}`, { version: 1, sortOrder: 1 }),
      await call('ownerT2', 'PATCH', `/services/${svc.id}`, { version: 2, sortOrder: 1 }),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    const t2 = await call('ownerT2', 'GET', '/services');
    expect((json(t2.text).items as { id: string }[]).map((i) => i.id)).toEqual([foreign.id]);
    expect(t2.text).not.toContain(svc.name);
  });

  it('archived services are hidden unless asked; sorted by sortOrder, name, id', async () => {
    const late = await created('owner', { sortOrder: 50 });
    const early = await created('owner', { sortOrder: -50 });
    const gone = await created('owner');
    const archive = await call('owner', 'PATCH', `/services/${gone.id}`, {
      version: 1,
      status: 'archived',
    });
    expect(serviceSchema.parse(json(archive.text))).toMatchObject({ status: 'archived' });
    const active = json((await call('owner', 'GET', '/services')).text).items as {
      id: string;
    }[];
    const ids = active.map((i) => i.id);
    expect(ids).not.toContain(gone.id);
    expect(ids.indexOf(early.id)).toBeLessThan(ids.indexOf(late.id));
    const all = await call('owner', 'GET', '/services?includeArchived=true');
    expect((json(all.text).items as { id: string }[]).map((i) => i.id)).toContain(gone.id);
    expect(codeOf(await call('owner', 'GET', '/services?includeArchived=yes'))).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('names are unique in any case among active services; an archived name is free', async () => {
    const name = `Triet long ${suffix()}`;
    const first = await created('owner', { name });
    const again = await call('owner', 'POST', '/services', body({ name: name.toUpperCase() }));
    expect(codeOf(again)).toBe('409 SERVICE_NAME_TAKEN');
    const other = await created('owner');
    const rename = await call('owner', 'PATCH', `/services/${other.id}`, {
      version: 1,
      name: name.toLowerCase(),
    });
    expect(codeOf(rename)).toBe('409 SERVICE_NAME_TAKEN');
    await call('owner', 'PATCH', `/services/${first.id}`, { version: 1, status: 'archived' });
    const reused = await created('owner', { name });
    expect(reused.id).not.toBe(first.id);
    const restore = await call('owner', 'PATCH', `/services/${first.id}`, {
      version: 2,
      status: 'active',
    });
    expect(codeOf(restore)).toBe('409 SERVICE_NAME_TAKEN');
  });

  it('a stale version is 409 VERSION_CONFLICT and changes nothing', async () => {
    const svc = await created('owner');
    const one = await call('owner', 'PATCH', `/services/${svc.id}`, {
      version: 1,
      durationMinutes: 90,
    });
    expect(one.status, one.text).toBe(200);
    const stale = await call('owner', 'PATCH', `/services/${svc.id}`, {
      version: 1,
      durationMinutes: 30,
    });
    expect(codeOf(stale)).toBe('409 VERSION_CONFLICT');
    const list = json((await call('owner', 'GET', '/services')).text).items as {
      id: string;
      durationMinutes: number;
      version: number;
    }[];
    expect(list.find((i) => i.id === svc.id)).toMatchObject({ durationMinutes: 90, version: 2 });
  });

  it.each([
    ['an unknown key', { name: 'X', durationMinutes: 60, color: 'red' }],
    ['a duration off the 5-minute grid', { name: 'X', durationMinutes: 62 }],
    ['an empty name', { name: '   ', durationMinutes: 60 }],
  ])('POST with %s is 400 BAD_REQUEST', async (_label, payload) => {
    expect(codeOf(await call('owner', 'POST', '/services', payload))).toBe('400 BAD_REQUEST');
  });

  it('PATCH with an unknown key or without a field is 400 BAD_REQUEST', async () => {
    const svc = await created('owner');
    for (const payload of [{ version: 1, colour: 'x' }, { version: 1 }, { sortOrder: 1 }])
      expect(codeOf(await call('owner', 'PATCH', `/services/${svc.id}`, payload))).toBe(
        '400 BAD_REQUEST',
      );
  });
});

describe('/branches/:branchId/services', () => {
  it('four cases: covered readers read, 403 without a permission, 404 outside or foreign', async () => {
    const svc = await created('owner');
    for (const [key, branch] of [
      ['owner', A],
      ['owner', B],
      ['mgrA', A],
      ['saleA', A],
      ['settingsA', A],
    ] as const) {
      const reply = await call(key, 'GET', `/branches/${branch}/services`);
      expect(reply.status, `${key} ${reply.text}`).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const item = (json(reply.text).items as { service: { id: string } }[]).find(
        (i) => i.service.id === svc.id,
      );
      expect(item).toMatchObject({
        service: { imageUrl: null, hasImage: false },
        enabled: false,
        durationMinutes: null,
        cleanupMinutes: null,
        effectiveDurationMinutes: 60,
        effectiveCleanupMinutes: 0,
      });
    }
    expect(codeOf(await call('chatOnly', 'GET', `/branches/${A}/services`))).toBe(
      '403 PERMISSION_DENIED',
    );
    const misses = [
      await call('owner', 'GET', `/branches/${uuidv7()}/services`),
      await call('owner', 'GET', '/branches/not-a-uuid/services'),
      await call('owner', 'GET', `/branches/${F}/services`),
      await call('mgrA', 'GET', `/branches/${B}/services`),
      await call('saleA', 'GET', `/branches/${B}/services`),
      await call('settingsA', 'GET', `/branches/${B}/services`),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
  });

  it('PUT: booking.settings over the branch; 403 without it; 404 outside or foreign', async () => {
    const svc = await created('owner');
    const put = (key: Key, branch: string, service: string, payload: unknown) =>
      call(key, 'PUT', `/branches/${branch}/services/${service}`, payload);
    const on = await put('owner', B, svc.id, { enabled: true, durationMinutes: 45 });
    expect(on.status, on.text).toBe(200);
    expect(json(on.text)).toEqual({
      serviceId: svc.id,
      enabled: true,
      durationMinutes: 45,
      cleanupMinutes: null,
    });
    for (const key of ['mgrA', 'settingsA'] as const) {
      const reply = await put(key, A, svc.id, { enabled: true, cleanupMinutes: 10 });
      expect(reply.status, `${key} ${reply.text}`).toBe(200);
    }
    const list = json((await call('saleA', 'GET', `/branches/${A}/services`)).text).items as {
      service: { id: string };
    }[];
    expect(list.find((i) => i.service.id === svc.id)).toMatchObject({
      enabled: true,
      durationMinutes: null,
      cleanupMinutes: 10,
      effectiveDurationMinutes: 60,
      effectiveCleanupMinutes: 10,
    });
    for (const key of ['saleA', 'chatOnly'] as const)
      expect(codeOf(await put(key, A, svc.id, { enabled: true }))).toBe('403 PERMISSION_DENIED');
    const foreign = await created('ownerT2');
    const misses = [
      await put('owner', uuidv7(), svc.id, { enabled: true }),
      await put('owner', 'not-a-uuid', svc.id, { enabled: true }),
      await put('owner', F, svc.id, { enabled: true }),
      await put('owner', A, foreign.id, { enabled: true }),
      await put('owner', A, uuidv7(), { enabled: true }),
      await put('owner', A, 'not-a-uuid', { enabled: true }),
      await put('mgrA', B, svc.id, { enabled: true }),
      await put('settingsA', B, svc.id, { enabled: true }),
      await put('ownerT2', F, svc.id, { enabled: true }),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    expect(codeOf(await put('owner', A, svc.id, { enabled: true, extra: 1 }))).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('an archived service cannot be enabled (409 SERVICE_ARCHIVED); disabling is fine', async () => {
    const svc = await created('owner');
    await call('owner', 'PATCH', `/services/${svc.id}`, { version: 1, status: 'archived' });
    const on = await call('owner', 'PUT', `/branches/${A}/services/${svc.id}`, { enabled: true });
    expect(codeOf(on)).toBe('409 SERVICE_ARCHIVED');
    const off = await call('owner', 'PUT', `/branches/${A}/services/${svc.id}`, {
      enabled: false,
    });
    expect(off.status, off.text).toBe(200);
    const list = json((await call('owner', 'GET', `/branches/${A}/services`)).text).items as {
      service: { id: string };
    }[];
    expect(list.map((i) => i.service.id)).not.toContain(svc.id);
  });
});

describe('audit service.changed', () => {
  it('one row per change, none for a refused or empty change, never a name or description', async () => {
    const before = (await audits(ta)).length;
    const svc = await created('owner', { name: `${MARKER} ten`, description: MARKER });
    const made = await audits(ta, svc.id);
    expect(made).toHaveLength(1);
    expect(made[0]!.after).toMatchObject({ action: 'created' });
    const taken = await call('owner', 'POST', '/services', body({ name: `${MARKER} ten` }));
    expect(codeOf(taken)).toBe('409 SERVICE_NAME_TAKEN');
    const same = await call('owner', 'PATCH', `/services/${svc.id}`, {
      version: 1,
      durationMinutes: 60,
    });
    expect(same.status, same.text).toBe(200);
    expect(serviceSchema.parse(json(same.text)).version).toBe(1);
    const edit = await call('owner', 'PATCH', `/services/${svc.id}`, {
      version: 1,
      durationMinutes: 75,
      description: `${MARKER} moi`,
    });
    expect(edit.status, edit.text).toBe(200);
    const stale = await call('owner', 'PATCH', `/services/${svc.id}`, { version: 1, sortOrder: 9 });
    expect(codeOf(stale)).toBe('409 VERSION_CONFLICT');
    const put = await call('owner', 'PUT', `/branches/${A}/services/${svc.id}`, {
      enabled: true,
      cleanupMinutes: 15,
    });
    expect(put.status, put.text).toBe(200);
    const again = await call('owner', 'PUT', `/branches/${A}/services/${svc.id}`, {
      enabled: true,
      cleanupMinutes: 15,
    });
    expect(again.status, again.text).toBe(200);
    const rows = await audits(ta, svc.id);
    expect(rows).toHaveLength(3);
    expect(new Set(rows[1]!.after.fieldCodes as string[])).toEqual(
      new Set(['duration_minutes', 'description']),
    );
    expect(rows[2]!.after).toMatchObject({ branchId: A });
    expect(new Set(rows[2]!.after.fieldCodes as string[])).toEqual(
      new Set(['branch_enabled', 'branch_cleanup_minutes']),
    );
    expect((await audits(ta)).length - before).toBe(3);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(MARKER);
    expect(dump).not.toContain(svc.name);
    expect(logs.join('\n')).not.toContain(MARKER);
  });
});

describe(`at most ${BOOKING_SERVICE_MAX} active services`, () => {
  it('two concurrent creates at the edge: one wins; archive frees a slot; restore re-checks', async () => {
    await withTenant(tc, (tx) =>
      tx.insert(services).values(
        Array.from({ length: BOOKING_SERVICE_MAX - 1 }, (_, i) => ({
          id: uuidv7(),
          tenantId: tc,
          name: `Seed ${i} ${suffix()}`,
          durationMinutes: 30,
        })),
      ),
    );
    const race = await Promise.all([
      call('ownerC', 'POST', '/services', body()),
      call('ownerC', 'POST', '/services', body()),
    ]);
    expect(race.map(codeOf).sort()).toEqual(['201', '409 SERVICE_LIMIT_REACHED']);
    expect(codeOf(await call('ownerC', 'POST', '/services', body()))).toBe(
      '409 SERVICE_LIMIT_REACHED',
    );
    const winner = serviceSchema.parse(json(race.find((r) => r.status === 201)!.text));
    const archived = await call('ownerC', 'PATCH', `/services/${winner.id}`, {
      version: 1,
      status: 'archived',
    });
    expect(archived.status, archived.text).toBe(200);
    expect((await call('ownerC', 'POST', '/services', body())).status).toBe(201);
    const restore = await call('ownerC', 'PATCH', `/services/${winner.id}`, {
      version: 2,
      status: 'active',
    });
    expect(codeOf(restore)).toBe('409 SERVICE_LIMIT_REACHED');
    const count = await withTenant(tc, async (tx) => {
      const { rows } = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS "n" FROM services WHERE status = 'active'`,
      );
      return rows[0]!.n;
    });
    expect(count).toBe(BOOKING_SERVICE_MAX);
  }, 60_000);
});
