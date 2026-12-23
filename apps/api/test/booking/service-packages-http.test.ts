// S13-08b (erd.md §18; permissions.md §7.12; CLAUDE.md invariants 1, 2, 3, 8): the service package
// catalogue over real HTTP. Every route needs booking.settings `all` (a branch manager, a sale and a
// chat-only user: 403), another tenant's or missing id is the same 404. Names unique in any case
// among active packages, 100 active at most (two concurrent creates at the edge: one wins), 1-5
// lines of active services, optimistic version, an archived package accepts only a restore, one
// `booking.package_catalog_changed` audit row per change with the action and codes only.
// Second half: the image flow, over real HTTP with an in-memory BrandingStorage (S3 calls spied,
// the byte checks real): slot → associate → remove; a failed write deletes the new object.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  SERVICE_PACKAGE_MAX,
  type Permission,
  type ServicePackage,
  servicePackageSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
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
import sharp from 'sharp';
import { BookingModule } from '../../src/modules/booking/booking.module.js';
import { BrandingStorage } from '../../src/platform/storage/branding-storage.js';

// Both describes share one database pool: close every app only after the last test.
const openApps: Array<{ close(): Promise<void> }> = [];
afterAll(async () => {
  for (const app of openApps) await app.close();
  await closeDatabase();
});

describe('service package catalogue', () => {
  type Key = 'owner' | 'mgrA' | 'saleA' | 'chatOnly' | 'ownerT2' | 'ownerC';
  const MARKER = `Bi mat ${uuidv7().slice(-8)}`;
  const logs: string[] = [];
  let server: Server;
  let ta: string;
  let tb: string;
  let tc: string;
  let actors: Record<Key, SignedIn>;
  const hostOf: Record<string, string> = {};
  const HOST = {
    a: `pkg-${uuidv7()}.spa.localhost`,
    b: `pkg-b-${uuidv7()}.spa.localhost`,
    c: `pkg-c-${uuidv7()}.spa.localhost`,
  };
  const tenantOfKey = (key: Key) =>
    key === 'ownerT2' ? HOST.b : key === 'ownerC' ? HOST.c : HOST.a;
  const call = (key: Key, method: string, path: string, body?: unknown) =>
    send(server.port, method, `${tenantOfKey(key)}:${server.port}`, path, {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const suffix = () => uuidv7().slice(-8);
  const line = (serviceId: string, sessionsIncluded = 3) => ({ serviceId, sessionsIncluded });
  const problemOf = (text: string) => {
    const b = json(text);
    delete b.requestId;
    return b;
  };

  async function service(key: Key = 'owner') {
    const reply = await call(key, 'POST', '/services', {
      name: `Dich vu ${suffix()}`,
      durationMinutes: 60,
    });
    expect(reply.status, reply.text).toBe(201);
    return json(reply.text).id as string;
  }
  async function made(key: Key = 'owner', extra: Record<string, unknown> = {}) {
    const items = (extra.items as unknown[] | undefined) ?? [line(await service(key))];
    const reply = await call(key, 'POST', '/service-packages', {
      name: `Goi ${suffix()}`,
      ...extra,
      items,
    });
    expect(reply.status, reply.text).toBe(201);
    return servicePackageSchema.parse(json(reply.text));
  }
  const patch = (key: Key, p: ServicePackage, body: Record<string, unknown>) =>
    call(key, 'PATCH', `/service-packages/${p.id}`, { version: p.version, ...body });
  const audits = (tenantId: string, objectId?: string) =>
    withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ objectId: string; after: Record<string, unknown> }>(
        sql`SELECT object_id::text AS "objectId", after FROM audit_logs
      WHERE action = 'booking.package_catalog_changed'
        AND (${objectId ?? null}::uuid IS NULL OR object_id = ${objectId ?? null}::uuid)
      ORDER BY created_at, id`,
      );
      return rows;
    });
  const countNamed = (tenantId: string, name: string) =>
    withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS "n" FROM service_packages WHERE name = ${name}`,
      );
      return rows[0]!.n;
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
    const keys: Key[] = ['owner', 'mgrA', 'saleA', 'chatOnly', 'ownerT2', 'ownerC'];
    const entries: [Key, SignedIn][] = [];
    for (const key of keys) {
      const tenant = key === 'ownerT2' ? tb : key === 'ownerC' ? tc : ta;
      entries.push([key, await signedIn(tenant, `Staff ${key}`)]);
    }
    actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
    const A = uuidv7();
    await withTenant(ta, (tx) =>
      tx.insert(branches).values([{ id: A, tenantId: ta, name: 'Branch A' }]),
    );
    const chatOnly = await customRole(ta, [['chat.view', 'all']]);
    await withTenant(ta, async (tx) => {
      const ids = await seedSystemRoles(tx, ta);
      const plan: [Key, string, string | null][] = [
        ['owner', ids.owner, null],
        ['mgrA', ids.manager, A],
        ['saleA', ids.sale, A],
        ['chatOnly', chatOnly, null],
      ];
      for (const [key, roleId, branchId] of plan)
        await tx
          .insert(userBranchRoles)
          .values({ tenantId: ta, userId: actors[key].userId, roleId, branchId });
    });
    for (const [tenantId, key] of [
      [tb, 'ownerT2'],
      [tc, 'ownerC'],
    ] as const) {
      const branchId = uuidv7();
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
    // Closed in the file-level afterAll: closing the Nest app closes the shared pool,
    // which the sibling describe still needs.
    if (server !== undefined) openApps.push(server.app);
  });

  describe('permissions on all six routes', () => {
    it('owner 2xx; no permission or branch scope 403; another tenant 404', async () => {
      const p = await made('owner', { description: MARKER });
      const foreign = await made('ownerT2');
      const routes: [string, string, (version: number) => unknown][] = [
        ['GET', '/service-packages', () => undefined],
        ['POST', '/service-packages', () => ({})],
        ['PATCH', `/service-packages/${p.id}`, (version) => ({ version, sortOrder: 5 })],
        ['POST', '/service-packages/image-uploads', () => ({ contentType: 'image/png' })],
        ['POST', `/service-packages/${p.id}/image`, (version) => ({ uploadKey: 'x', version })],
        ['POST', `/service-packages/${p.id}/image/remove`, (version) => ({ version })],
      ];
      for (const key of ['saleA', 'mgrA', 'chatOnly'] as const)
        for (const [method, path, body] of routes) {
          const reply = await call(key, method, path, body(1));
          expect(codeOf(reply), `${key} ${method} ${path}`).toBe('403 PERMISSION_DENIED');
        }
      const ok = await patch('owner', p, { sortOrder: 5 });
      expect(ok.status, ok.text).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect((await call('owner', 'GET', '/service-packages')).status).toBe(200);
      expect(
        (
          await call('owner', 'POST', '/service-packages/image-uploads', {
            contentType: 'image/png',
          })
        ).status,
      ).toBe(200);
      const misses = [
        await call('owner', 'PATCH', `/service-packages/${uuidv7()}`, { version: 1, sortOrder: 1 }),
        await call('owner', 'PATCH', '/service-packages/not-a-uuid', { version: 1, sortOrder: 1 }),
        await call('owner', 'PATCH', `/service-packages/${foreign.id}`, {
          version: 1,
          sortOrder: 1,
        }),
        await call('owner', 'POST', `/service-packages/${foreign.id}/image`, {
          uploadKey: 'x',
          version: 1,
        }),
        await call('owner', 'POST', `/service-packages/${foreign.id}/image/remove`, { version: 1 }),
        await call('ownerT2', 'PATCH', `/service-packages/${p.id}`, { version: 1, sortOrder: 1 }),
      ];
      for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
      // Same problem body for every miss; only `instance` (the route path) legitimately differs.
      const withoutInstance = (text: string) => {
        const b = problemOf(text);
        delete b.instance;
        return b;
      };
      for (const reply of misses)
        expect(withoutInstance(reply.text)).toEqual(withoutInstance(misses[0]!.text));
      const t2 = await call('ownerT2', 'GET', '/service-packages');
      expect((json(t2.text).items as { id: string }[]).map((i) => i.id)).toEqual([foreign.id]);
      expect(t2.text).not.toContain(MARKER);
    });
  });

  describe('create, read, list', () => {
    it('round-trips a package with its lines and sorts active before archived', async () => {
      const [s1, s2] = [await service(), await service()];
      const p = await made('owner', {
        description: MARKER,
        referencePriceVnd: 0,
        sortOrder: 7,
        items: [line(s1, 2), line(s2, 10)],
      });
      expect(p).toMatchObject({
        status: 'active',
        kind: 'sessions',
        validDays: null,
        version: 1,
        hasImage: false,
        imageUrl: null,
        description: MARKER,
        referencePriceVnd: 0,
        sortOrder: 7,
      });
      expect(p.items.map((i) => [i.serviceId, i.sessionsIncluded, i.serviceStatus]).sort()).toEqual(
        [
          [s1, 2, 'active'],
          [s2, 10, 'active'],
        ].sort(),
      );
      const gone = await made();
      expect((await patch('owner', gone, { status: 'archived' })).status).toBe(200);
      const list = json((await call('owner', 'GET', '/service-packages?includeArchived=true')).text)
        .items as ServicePackage[];
      const ids = list.map((i) => servicePackageSchema.parse(i).id);
      expect(ids).toContain(p.id);
      expect(ids.indexOf(p.id)).toBeLessThan(ids.indexOf(gone.id));
      const active = json((await call('owner', 'GET', '/service-packages')).text).items as {
        id: string;
      }[];
      expect(active.map((i) => i.id)).not.toContain(gone.id);
      expect((await call('owner', 'GET', '/service-packages?includeArchived=x')).status).toBe(400);
    });

    it('rejects bad bodies with 400 and bad lines with 422', async () => {
      const s = await service();
      const bad = async (extra: Record<string, unknown>) =>
        codeOf(
          await call('owner', 'POST', '/service-packages', {
            name: `G ${suffix()}`,
            items: [line(s)],
            ...extra,
          }),
        );
      expect(codeOf(await call('owner', 'POST', '/service-packages', {}))).toBe('400 BAD_REQUEST');
      expect(await bad({ items: [] })).toBe('400 BAD_REQUEST');
      expect(await bad({ items: [line(s), line(s)] })).toBe('400 BAD_REQUEST');
      const six = await Promise.all([1, 2, 3, 4, 5, 6].map(() => service()));
      expect(await bad({ items: six.map((id) => line(id)) })).toBe('400 BAD_REQUEST');
      expect(await bad({ items: [line(s, 0)] })).toBe('400 BAD_REQUEST');
      expect(await bad({ items: [line(s, 101)] })).toBe('400 BAD_REQUEST');
      expect(await bad({ referencePriceVnd: -1 })).toBe('400 BAD_REQUEST');
      expect(await bad({ name: '' })).toBe('400 BAD_REQUEST');
      expect(await bad({ unknown: 1 })).toBe('400 BAD_REQUEST');
      expect(await bad({ items: [line(uuidv7())] })).toBe('422 SERVICE_PACKAGE_SERVICE_INVALID');
      const foreign = await service('ownerT2');
      expect(await bad({ items: [line(foreign)] })).toBe('422 SERVICE_PACKAGE_SERVICE_INVALID');
      const archived = await service();
      await call('owner', 'PATCH', `/services/${archived}`, { version: 1, status: 'archived' });
      expect(await bad({ items: [line(archived)] })).toBe('422 SERVICE_PACKAGE_SERVICE_INVALID');
    });
  });

  describe('kind and validity days (S31-03)', () => {
    const unlimited = (serviceId: string) => ({ serviceId, sessionsIncluded: null });
    const post = (extra: Record<string, unknown>) =>
      call('owner', 'POST', '/service-packages', { name: `K ${suffix()}`, ...extra });
    const stored = async (id: string) =>
      (
        json((await call('owner', 'GET', '/service-packages?includeArchived=true')).text)
          .items as ServicePackage[]
      ).find((i) => i.id === id);

    it('defaults to sessions with no validity', async () => {
      const p = await made();
      expect({ kind: p.kind, validDays: p.validDays }).toEqual({
        kind: 'sessions',
        validDays: null,
      });
    });

    it('creates a time package with unlimited lines and reads it back', async () => {
      const s = await service();
      const p = await made('owner', { kind: 'time', validDays: 30, items: [unlimited(s)] });
      expect(await stored(p.id)).toMatchObject({
        kind: 'time',
        validDays: 30,
        items: [{ serviceId: s, sessionsIncluded: null }],
      });
      expect(new Set((await audits(ta, p.id))[0]!.after.fieldCodes as string[])).toEqual(
        new Set(['name', 'valid_days', 'items']),
      );
    });

    it('rejects a body whose lines or validity do not fit the kind', async () => {
      const s = await service();
      for (const extra of [
        { kind: 'time', items: [unlimited(s)] },
        { kind: 'time', validDays: null, items: [unlimited(s)] },
        { kind: 'time', validDays: 30, items: [line(s)] },
        { kind: 'sessions', items: [unlimited(s)] },
        { validDays: 0, items: [line(s)] },
        { validDays: 3651, items: [line(s)] },
        { validDays: 1.5, items: [line(s)] },
      ])
        expect(codeOf(await post(extra)), JSON.stringify(extra)).toBe('400 BAD_REQUEST');
    });

    it('edits validDays alone, audits the column code and keeps it when not sent', async () => {
      const s = await service();
      const p = await made('owner', { kind: 'time', validDays: 30, items: [unlimited(s)] });
      const changed = servicePackageSchema.parse(
        json((await patch('owner', p, { validDays: 60 })).text),
      );
      expect(changed).toMatchObject({ kind: 'time', validDays: 60, version: 2 });
      expect((await audits(ta, p.id)).at(-1)!.after).toEqual({
        action: 'updated',
        fieldCodes: ['valid_days'],
      });
      const renamed = servicePackageSchema.parse(
        json((await patch('owner', changed, { name: `R ${suffix()}` })).text),
      );
      expect(renamed).toMatchObject({ validDays: 60, version: 3 });
    });

    it('refuses an edit that does not fit the stored kind and writes nothing', async () => {
      const s = await service();
      const time = await made('owner', { kind: 'time', validDays: 30, items: [unlimited(s)] });
      const counted = await made('owner', { items: [line(s, 2)] });
      for (const [p, body] of [
        [time, { validDays: null }],
        [time, { items: [line(s)] }],
        [counted, { items: [unlimited(s)] }],
        [counted, { kind: 'time' }],
        [time, { kind: 'sessions', validDays: 10 }],
      ] as const) {
        const before = (await audits(ta, p.id)).length;
        expect(codeOf(await patch('owner', p, body)), JSON.stringify(body)).toBe('400 BAD_REQUEST');
        expect(await stored(p.id)).toEqual(p);
        expect((await audits(ta, p.id)).length).toBe(before);
      }
    });

    it('keeps the 403 and 404 answers for bodies with the new fields', async () => {
      const p = await made('owner', { validDays: 90 });
      for (const key of ['saleA', 'mgrA', 'chatOnly'] as const)
        expect(codeOf(await patch(key, p, { validDays: 10 }))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await patch('ownerT2', p, { validDays: 10 }))).toBe('404 NOT_FOUND');
      expect(await stored(p.id)).toMatchObject({ validDays: 90, version: 1 });
    });
  });

  describe('names, versions, archive and restore', () => {
    it('names are unique in any case among active packages; an archived name is reusable', async () => {
      const p = await made('owner', { name: `Trat ${suffix()}` });
      const s = await service();
      const dup = await call('owner', 'POST', '/service-packages', {
        name: p.name.toUpperCase(),
        items: [line(s)],
      });
      expect(codeOf(dup)).toBe('409 SERVICE_PACKAGE_NAME_TAKEN');
      expect(await countNamed(ta, p.name.toUpperCase())).toBe(0);
      const archived = await patch('owner', p, { status: 'archived' });
      const again = await made('owner', { name: p.name });
      expect(again.id).not.toBe(p.id);
      const restore = await patch('owner', servicePackageSchema.parse(json(archived.text)), {
        status: 'active',
      });
      expect(codeOf(restore)).toBe('409 SERVICE_PACKAGE_NAME_TAKEN');
    });

    it('a stale version is 409; an archived package accepts only a restore; restore keeps its lines', async () => {
      const p = await made();
      const ok = servicePackageSchema.parse(
        json((await patch('owner', p, { name: `N ${suffix()}` })).text),
      );
      expect(ok.version).toBe(2);
      expect(codeOf(await patch('owner', p, { sortOrder: 9 }))).toBe('409 VERSION_CONFLICT');
      const archived = servicePackageSchema.parse(
        json((await patch('owner', ok, { status: 'archived' })).text),
      );
      expect(archived).toMatchObject({ status: 'archived', version: 3 });
      expect(codeOf(await patch('owner', archived, { name: 'Moi' }))).toBe(
        '409 SERVICE_PACKAGE_ARCHIVED',
      );
      expect(codeOf(await patch('owner', archived, { items: [line(await service())] }))).toBe(
        '409 SERVICE_PACKAGE_ARCHIVED',
      );
      const restored = servicePackageSchema.parse(
        json((await patch('owner', archived, { status: 'active' })).text),
      );
      expect(restored).toMatchObject({ status: 'active', version: 4, name: ok.name });
      expect(restored.items).toEqual(ok.items);
      expect((await patch('owner', restored, { status: 'active', name: 'x' })).status).toBe(400);
    });

    it('replaces the lines, refuses an archived service and keeps the old lines on failure', async () => {
      const [s1, s2] = [await service(), await service()];
      const p = await made('owner', { items: [line(s1, 2)] });
      const replaced = servicePackageSchema.parse(
        json((await patch('owner', p, { items: [line(s2, 4)] })).text),
      );
      expect(replaced.items.map((i) => [i.serviceId, i.sessionsIncluded])).toEqual([[s2, 4]]);
      const dead = await service();
      await call('owner', 'PATCH', `/services/${dead}`, { version: 1, status: 'archived' });
      expect(codeOf(await patch('owner', replaced, { items: [line(dead)] }))).toBe(
        '422 SERVICE_PACKAGE_SERVICE_INVALID',
      );
      const foreign = await service('ownerT2');
      expect(codeOf(await patch('owner', replaced, { items: [line(foreign)] }))).toBe(
        '422 SERVICE_PACKAGE_SERVICE_INVALID',
      );
      const after = json((await call('owner', 'GET', '/service-packages')).text)
        .items as ServicePackage[];
      expect(after.find((i) => i.id === p.id)).toMatchObject({ version: 2, items: replaced.items });
    });

    it('a body equal to the current state writes nothing: no version bump, no audit row', async () => {
      const p = await made('owner', { sortOrder: 4 });
      const before = (await audits(ta, p.id)).length;
      const same = await patch('owner', p, {
        sortOrder: 4,
        items: p.items.map((i) => line(i.serviceId, i.sessionsIncluded!)),
      });
      expect(servicePackageSchema.parse(json(same.text))).toMatchObject({ version: 1 });
      expect((await audits(ta, p.id)).length).toBe(before);
    });
  });

  describe('audit', () => {
    it('holds the action and column codes only, and shares the write transaction', async () => {
      const p = await made('owner', {
        name: `Bi mat ${MARKER}`,
        description: MARKER,
        referencePriceVnd: 900000,
      });
      const s = await service();
      await patch('owner', p, { name: `Doi ${MARKER}`, sortOrder: 3, items: [line(s)] });
      const rows = await audits(ta, p.id);
      expect(rows.map((r) => r.after.action)).toEqual(['created', 'updated']);
      expect(new Set(rows[0]!.after.fieldCodes as string[])).toEqual(
        new Set(['name', 'description', 'reference_price_vnd', 'items']),
      );
      expect(new Set(rows[1]!.after.fieldCodes as string[])).toEqual(
        new Set(['name', 'sort_order', 'items']),
      );
      for (const row of rows)
        expect(Object.keys(row.after).sort()).toEqual(['action', 'fieldCodes']);
      expect(JSON.stringify(rows)).not.toContain(MARKER);
      expect(logs.join('\n')).not.toContain(MARKER);
      const failing = vi
        .spyOn(server.app.get(AuditWriter), 'record')
        .mockRejectedValueOnce(new Error('audit failed'));
      const name = `Rollback ${suffix()}`;
      try {
        const reply = await call('owner', 'POST', '/service-packages', { name, items: [line(s)] });
        expect(reply.status).toBe(500);
      } finally {
        failing.mockRestore();
      }
      expect(await countNamed(ta, name)).toBe(0);
    });
  });

  describe(`at most ${SERVICE_PACKAGE_MAX} active packages`, () => {
    it('two concurrent creates at the edge: one wins; archive frees a slot; restore re-checks', async () => {
      const owner = actors.ownerC.userId;
      await withTenant(tc, (tx) =>
        tx.execute(sql`INSERT INTO service_packages (id, tenant_id, name, created_by, updated_by)
        SELECT gen_random_uuid(), ${tc}::uuid, 'Fill ' || n, ${owner}::uuid, ${owner}::uuid
        FROM generate_series(1, ${SERVICE_PACKAGE_MAX - 2}) AS n`),
      );
      const s = await service('ownerC');
      const first = await made('ownerC', { items: [line(s)] });
      const attempt = () =>
        call('ownerC', 'POST', '/service-packages', { name: `Edge ${suffix()}`, items: [line(s)] });
      const replies = await Promise.all([attempt(), attempt()]);
      expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(codeOf(replies.find((r) => r.status === 409)!)).toBe(
        '409 SERVICE_PACKAGE_LIMIT_REACHED',
      );
      expect(codeOf(await attempt())).toBe('409 SERVICE_PACKAGE_LIMIT_REACHED');
      const archived = servicePackageSchema.parse(
        json((await patch('ownerC', first, { status: 'archived' })).text),
      );
      expect((await attempt()).status).toBe(201);
      expect(codeOf(await patch('ownerC', archived, { status: 'active' }))).toBe(
        '409 SERVICE_PACKAGE_LIMIT_REACHED',
      );
    }, 60_000);
  });
});

describe('service package image', () => {
  const MARKER = `Bi mat ${uuidv7().slice(-8)}`;
  const logs: string[] = [];
  const objects = new Map<string, Uint8Array>();
  const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;
  let server: Server;
  let ta: string;
  let owner: SignedIn;
  const host = `pkgimg-${uuidv7()}.spa.localhost`;
  const call = (method: string, path: string, body?: unknown) =>
    send(server.port, method, `${host}:${server.port}`, path, {
      lines: [['authorization', `Bearer ${owner.token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const png = (width = 600, height = 400) =>
    sharp({ create: { width, height, channels: 3, background: '#b6457f' } })
      .png()
      .toBuffer();
  const parsePackage = (text: string) => servicePackageSchema.parse(json(text));
  const reads = () => [...objects.keys()].filter((k) => !k.includes('/uploads/')).sort();
  const keyOf = (id: string) =>
    withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<{ key: string | null }>(
        sql`SELECT image_key AS "key" FROM service_packages WHERE id = ${id}::uuid`,
      );
      return rows[0]!.key;
    });
  const audits = (id: string) =>
    withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<{ after: Record<string, unknown> }>(
        sql`SELECT after FROM audit_logs WHERE action = 'booking.package_catalog_changed'
        AND object_id = ${id}::uuid ORDER BY created_at, id`,
      );
      return rows.map((r) => r.after);
    });
  async function made(): Promise<ServicePackage> {
    const svc = await call('POST', '/services', {
      name: `Dv ${uuidv7().slice(-8)}`,
      durationMinutes: 30,
    });
    const reply = await call('POST', '/service-packages', {
      name: `Goi ${MARKER} ${uuidv7().slice(-8)}`,
      items: [{ serviceId: json(svc.text).id, sessionsIncluded: 2 }],
    });
    expect(reply.status, reply.text).toBe(201);
    return parsePackage(reply.text);
  }
  /** A slot plus its uploaded bytes (what the browser would POST to the presigned URL). */
  async function uploaded(bytes: Uint8Array | undefined) {
    const slot = await call('POST', '/service-packages/image-uploads', {
      contentType: 'image/png',
    });
    expect(slot.status, slot.text).toBe(200);
    const { uploadKey } = json(slot.text) as { uploadKey: string };
    if (bytes) objects.set(uploadKey, bytes);
    return uploadKey;
  }
  const associate = (p: ServicePackage, uploadKey: string, version = p.version) =>
    call('POST', `/service-packages/${p.id}/image`, { uploadKey, version });

  beforeAll(async () => {
    ta = await createTestTenant();
    owner = await signedIn(ta, 'Staff owner');
    await withTenant(ta, async (tx) => {
      await tx.insert(branches).values({ id: uuidv7(), tenantId: ta, name: 'Branch A' });
      const ids = await seedSystemRoles(tx, ta);
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: owner.userId, roleId: ids.owner, branchId: null });
    });
    const app = await createApp(
      config,
      createLogger('debug', { write: (line: string) => void logs.push(line) }),
      [],
      { tenantResolver: { resolve: async () => ta } },
    );
    await app.listen(0, '127.0.0.1');
    server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
    const storage = app.select(BookingModule).get(BrandingStorage, { strict: true });
    vi.spyOn(storage, 'available', 'get').mockReturnValue(true);
    vi.spyOn(storage, 'createPortalUpload').mockImplementation(async (tenantId, kind) => {
      expect(kind).toBe('package');
      return {
        url: 'https://upload.invalid/',
        fields: {},
        uploadKey: `tenants/${tenantId}/portal/uploads/${uuidv7()}`,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      };
    });
    vi.spyOn(storage, 'readPortalUpload').mockImplementation(async (_t, key, max) => {
      const bytes = objects.get(key);
      return bytes === undefined ? undefined : bytes.byteLength > max ? 'too_large' : bytes;
    });
    vi.spyOn(storage, 'putPortalAsset').mockImplementation(async (tenantId, bytes, type) => {
      const key = `tenants/${tenantId}/portal/${uuidv7()}.${EXT[type]}`;
      objects.set(key, bytes);
      return key;
    });
    vi.spyOn(storage, 'deletePortalObject').mockImplementation(async (_t, key) => {
      objects.delete(key);
    });
    vi.spyOn(storage, 'createPortalReadUrl').mockImplementation(
      async (_t, key) => `https://signed.invalid/${key}?X-Amz-Signature=1`,
    );
  }, 60_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    if (server !== undefined) openApps.push(server.app);
  });

  describe('package image', () => {
    it('associates a 600 x 400 image, signs a read URL and audits only the column code', async () => {
      const p = await made();
      const upload = await uploaded(await png());
      const reply = await associate(p, upload);
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const after = parsePackage(reply.text);
      expect(after).toMatchObject({ hasImage: true, version: 2 });
      expect(after.imageUrl).toContain('X-Amz-Signature=');
      const key = (await keyOf(p.id))!;
      expect(key).toMatch(new RegExp(`^tenants/${ta}/portal/[0-9a-f-]{36}\\.png$`));
      expect(objects.has(upload)).toBe(false);
      expect(reads()).toContain(key);
      const rows = await audits(p.id);
      expect(rows.at(-1)).toEqual({ action: 'image_changed', fieldCodes: ['image_key'] });
      expect(JSON.stringify(rows)).not.toContain(key);
      expect(logs.join('\n')).not.toContain(key);
      expect(logs.join('\n')).not.toContain(MARKER);
    });

    it('replacing the image deletes the old object; remove clears the key and deletes it', async () => {
      const p = await made();
      const first = parsePackage((await associate(p, await uploaded(await png()))).text);
      const oldKey = (await keyOf(p.id))!;
      const second = parsePackage(
        (await associate(first, await uploaded(await png(800, 500)))).text,
      );
      expect(objects.has(oldKey)).toBe(false);
      const newKey = (await keyOf(p.id))!;
      expect(newKey).not.toBe(oldKey);
      const removed = await call('POST', `/service-packages/${p.id}/image/remove`, {
        version: second.version,
      });
      expect(removed.status, removed.text).toBe(200);
      expect(parsePackage(removed.text)).toMatchObject({
        hasImage: false,
        imageUrl: null,
        version: 4,
      });
      expect(await keyOf(p.id)).toBeNull();
      expect(objects.has(newKey)).toBe(false);
      expect((await audits(p.id)).map((a) => a.action)).toEqual([
        'created',
        'image_changed',
        'image_changed',
        'image_changed',
      ]);
    });

    it('rejects a foreign key prefix (400) and a missing upload (409) without a write', async () => {
      const p = await made();
      const foreign = `tenants/${uuidv7()}/portal/uploads/${uuidv7()}`;
      objects.set(foreign, await png());
      expect(codeOf(await associate(p, foreign))).toBe('400 SERVICE_PACKAGE_IMAGE_INVALID');
      expect(objects.has(foreign)).toBe(true);
      expect(codeOf(await associate(p, await uploaded(undefined)))).toBe(
        '409 SERVICE_PACKAGE_IMAGE_NOT_UPLOADED',
      );
      expect(await keyOf(p.id)).toBeNull();
    });

    it('rejects bad bytes (422) and deletes the upload slot', async () => {
      const p = await made();
      const before = reads();
      const cases = [
        Buffer.from('not an image'),
        await png(599, 400),
        await png(600, 399),
        await png(4097, 600),
        Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64)]),
        Buffer.alloc(3 * 1024 * 1024 + 1),
      ];
      for (const bytes of cases) {
        const upload = await uploaded(bytes);
        expect(codeOf(await associate(p, upload))).toBe('422 SERVICE_PACKAGE_IMAGE_INVALID');
        expect(objects.has(upload)).toBe(false);
      }
      expect(reads()).toEqual(before);
      expect(await keyOf(p.id)).toBeNull();
    });

    it('a stale version is 409 and an archived package is 409; the new object is deleted', async () => {
      const p = await made();
      const before = reads();
      expect(codeOf(await associate(p, await uploaded(await png()), p.version + 1))).toBe(
        '409 VERSION_CONFLICT',
      );
      expect(reads()).toEqual(before);
      const archived = parsePackage(
        (
          await call('PATCH', `/service-packages/${p.id}`, {
            version: p.version,
            status: 'archived',
          })
        ).text,
      );
      expect(codeOf(await associate(archived, await uploaded(await png())))).toBe(
        '409 SERVICE_PACKAGE_ARCHIVED',
      );
      expect(
        codeOf(
          await call('POST', `/service-packages/${p.id}/image/remove`, {
            version: archived.version,
          }),
        ),
      ).toBe('409 SERVICE_PACKAGE_ARCHIVED');
      expect(reads()).toEqual(before);
    });

    it('a failed write transaction deletes the new object and leaves the old image', async () => {
      const p = await made();
      const withImage = parsePackage((await associate(p, await uploaded(await png()))).text);
      const oldKey = (await keyOf(p.id))!;
      const before = reads();
      const failing = vi
        .spyOn(server.app.get(AuditWriter), 'record')
        .mockRejectedValueOnce(new Error('audit failed'));
      try {
        const reply = await associate(withImage, await uploaded(await png()));
        expect(reply.status).toBe(500);
      } finally {
        failing.mockRestore();
      }
      expect(reads()).toEqual(before);
      expect(await keyOf(p.id)).toBe(oldKey);
      expect(objects.has(oldKey)).toBe(true);
    });

    it('a failed put leaves the package untouched', async () => {
      const p = await made();
      const storage = server.app.select(BookingModule).get(BrandingStorage, { strict: true });
      const failing = vi
        .spyOn(storage, 'putPortalAsset')
        .mockRejectedValueOnce(new Error('storage down'));
      try {
        expect((await associate(p, await uploaded(await png()))).status).toBe(500);
      } finally {
        failing.mockRestore();
      }
      expect(await keyOf(p.id)).toBeNull();
      expect((await audits(p.id)).map((a) => a.action)).toEqual(['created']);
    });
  });
});
