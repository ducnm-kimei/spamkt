// S32-04 P2 (erd.md; permissions.md §7.12; CLAUDE.md invariants 1, 2, 3, 8): the voucher catalogue
// over real HTTP. Every route needs booking.settings `all` (a branch manager, a sale and a chat-only
// user: 403; a revoked grant too once the permission cache is cleared); another tenant's or missing id
// is the same 404. Names unique in any case among active vouchers, 100 active at most (two concurrent
// creates at the edge: one wins), optimistic version, an archived voucher accepts only a restore, a
// sale price above the face value is accepted with a warning, one `billing.voucher_catalog_changed`
// audit row per change with the action and column codes only, in the write transaction.
// S32-06: GET /voucher-options, the seller's read (customer.order) of the active vouchers only.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  maskPhonesInText,
  type Permission,
  type Voucher,
  VOUCHER_MAX,
  voucherOptionListSchema,
  voucherSchema,
} from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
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

describe('voucher catalogue', () => {
  type Key = 'owner' | 'mgrA' | 'saleA' | 'chatOnly' | 'revoked' | 'seller' | 'ownerT2' | 'ownerC';
  const MARKER = `Bi mat ${uuidv7().slice(-8)}`;
  const logs: string[] = [];
  let server: Server;
  let ta: string;
  let tb: string;
  let tc: string;
  let actors: Record<Key, SignedIn>;
  const hostOf: Record<string, string> = {};
  const HOST = {
    a: `vch-${uuidv7()}.spa.localhost`,
    b: `vch-b-${uuidv7()}.spa.localhost`,
    c: `vch-c-${uuidv7()}.spa.localhost`,
  };
  const tenantOfKey = (key: Key) =>
    key === 'ownerT2' ? HOST.b : key === 'ownerC' ? HOST.c : HOST.a;
  const call = (key: Key, method: string, path: string, body?: unknown) =>
    send(server.port, method, `${tenantOfKey(key)}:${server.port}`, path, {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const suffix = () => uuidv7().slice(-8);
  async function made(key: Key = 'owner', extra: Record<string, unknown> = {}) {
    const reply = await call(key, 'POST', '/vouchers', {
      name: `Voucher ${suffix()}`,
      faceValueVnd: 1_000_000,
      salePriceVnd: 900_000,
      ...extra,
    });
    expect(reply.status, reply.text).toBe(201);
    return voucherSchema.parse(json(reply.text));
  }
  const patch = (key: Key, v: Voucher, body: Record<string, unknown>) =>
    call(key, 'PATCH', `/vouchers/${v.id}`, { version: v.version, ...body });
  const audits = (tenantId: string, objectId?: string) =>
    withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ objectId: string; after: Record<string, unknown> }>(
        sql`SELECT object_id::text AS "objectId", after FROM audit_logs
      WHERE action = 'billing.voucher_catalog_changed'
        AND (${objectId ?? null}::uuid IS NULL OR object_id = ${objectId ?? null}::uuid)
      ORDER BY created_at, id`,
      );
      return rows;
    });
  const countNamed = (tenantId: string, name: string) =>
    withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS "n" FROM vouchers WHERE name = ${name}`,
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
    const keys: Key[] = [
      'owner',
      'mgrA',
      'saleA',
      'chatOnly',
      'revoked',
      'seller',
      'ownerT2',
      'ownerC',
    ];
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
    const revokable = await customRole(ta, [['booking.settings', 'all']]);
    const seller = await customRole(ta, [['customer.order', 'all']]);
    await withTenant(ta, async (tx) => {
      const ids = await seedSystemRoles(tx, ta);
      const plan: [Key, string, string | null][] = [
        ['owner', ids.owner, null],
        ['mgrA', ids.manager, A],
        ['saleA', ids.sale, A],
        ['chatOnly', chatOnly, null],
        ['revoked', revokable, null],
        ['seller', seller, null],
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
    if (server !== undefined) await server.app.close();
    await closeDatabase();
  });

  describe('permissions on all three routes', () => {
    it('owner 2xx; no permission or branch scope 403; another tenant or a bad id 404', async () => {
      const v = await made('owner', { name: `Voucher ${MARKER}` });
      const foreign = await made('ownerT2');
      const routes: [string, string, (version: number) => unknown][] = [
        ['GET', '/vouchers', () => undefined],
        ['POST', '/vouchers', () => ({})],
        ['PATCH', `/vouchers/${v.id}`, (version) => ({ version, sortOrder: 5 })],
      ];
      for (const key of ['saleA', 'mgrA', 'chatOnly'] as const)
        for (const [method, path, body] of routes) {
          const reply = await call(key, method, path, body(1));
          expect(codeOf(reply), `${key} ${method} ${path}`).toBe('403 PERMISSION_DENIED');
        }
      const ok = await patch('owner', v, { sortOrder: 5 });
      expect(ok.status, ok.text).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect((await call('owner', 'GET', '/vouchers')).status).toBe(200);
      const misses = [
        await call('owner', 'PATCH', `/vouchers/${uuidv7()}`, { version: 1, sortOrder: 1 }),
        await call('owner', 'PATCH', '/vouchers/not-a-uuid', { version: 1, sortOrder: 1 }),
        await call('owner', 'PATCH', `/vouchers/${foreign.id}`, { version: 1, sortOrder: 1 }),
        await call('ownerT2', 'PATCH', `/vouchers/${v.id}`, { version: 1, sortOrder: 1 }),
      ];
      for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
      // Same problem body for every miss; only `instance` (the route path) legitimately differs.
      const withoutInstance = (text: string) => {
        const b = json(text);
        delete b.requestId;
        delete b.instance;
        return b;
      };
      for (const reply of misses)
        expect(withoutInstance(reply.text)).toEqual(withoutInstance(misses[0]!.text));
      const t2 = await call('ownerT2', 'GET', '/vouchers');
      expect((json(t2.text).items as { id: string }[]).map((i) => i.id)).toEqual([foreign.id]);
      expect(t2.text).not.toContain(MARKER);
    });

    it('a revoked grant is 403 once the permission cache is cleared', async () => {
      const who = actors.revoked;
      expect((await call('revoked', 'GET', '/vouchers')).status).toBe(200);
      await withTenant(ta, async (tx) => {
        await lockRbacRevision(tx);
        const [held] = await tx
          .select({ roleId: userBranchRoles.roleId })
          .from(userBranchRoles)
          .where(eq(userBranchRoles.userId, who.userId));
        await tx
          .delete(rolePermissions)
          .where(
            and(
              eq(rolePermissions.roleId, held!.roleId),
              eq(rolePermissions.permissionKey, 'booking.settings'),
            ),
          );
      });
      await server.app.get(PermissionCache).invalidate(ta, [who.userId]);
      for (const [method, path, body] of [
        ['GET', '/vouchers', undefined],
        ['POST', '/vouchers', {}],
        ['PATCH', `/vouchers/${uuidv7()}`, { version: 1, sortOrder: 1 }],
      ] as const)
        expect(codeOf(await call('revoked', method, path, body))).toBe('403 PERMISSION_DENIED');
    });
  });

  describe('GET /voucher-options (S32-06)', () => {
    const optionsOf = async (key: Key) => {
      const reply = await call(key, 'GET', '/voucher-options');
      expect(reply.status, `${key} ${reply.text}`).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      return voucherOptionListSchema.parse(json(reply.text)).items;
    };
    const idsOf = async (key: Key) => (await optionsOf(key)).map((item) => item.id);

    it('customer.order reads the five sale fields; without it 403, signed out 401', async () => {
      const v = await made('owner', { validDays: 30 });
      for (const key of ['owner', 'mgrA', 'saleA'] as const) {
        const reply = await call(key, 'GET', '/voucher-options');
        expect(reply.status, `${key} ${reply.text}`).toBe(200);
        expect(reply.headers['cache-control']).toBe('no-store');
        const items = json(reply.text).items as Record<string, unknown>[];
        const found = items.find((item) => item.id === v.id)!;
        expect(Object.keys(found).sort()).toEqual([
          'faceValueVnd',
          'id',
          'name',
          'salePriceVnd',
          'validDays',
        ]);
        expect(found).toEqual({
          id: v.id,
          name: v.name,
          faceValueVnd: 1_000_000,
          salePriceVnd: 900_000,
          validDays: 30,
        });
      }
      expect(codeOf(await call('chatOnly', 'GET', '/voucher-options'))).toBe(
        '403 PERMISSION_DENIED',
      );
      const signedOut = await send(
        server.port,
        'GET',
        `${HOST.a}:${server.port}`,
        '/voucher-options',
        { lines: [] },
      );
      expect(signedOut.status).toBe(401);
    });

    it('a revoked customer.order is 403 once the permission cache is cleared', async () => {
      const who = actors.seller;
      await optionsOf('seller');
      await withTenant(ta, async (tx) => {
        await lockRbacRevision(tx);
        const [held] = await tx
          .select({ roleId: userBranchRoles.roleId })
          .from(userBranchRoles)
          .where(eq(userBranchRoles.userId, who.userId));
        await tx
          .delete(rolePermissions)
          .where(
            and(
              eq(rolePermissions.roleId, held!.roleId),
              eq(rolePermissions.permissionKey, 'customer.order'),
            ),
          );
      });
      await server.app.get(PermissionCache).invalidate(ta, [who.userId]);
      expect(codeOf(await call('seller', 'GET', '/voucher-options'))).toBe('403 PERMISSION_DENIED');
    });

    it('never lists another tenant voucher', async () => {
      const mine = await made('owner');
      const foreign = await made('ownerT2');
      const theirs = await idsOf('ownerT2');
      expect(theirs).toContain(foreign.id);
      expect(theirs).not.toContain(mine.id);
      expect(await idsOf('owner')).not.toContain(foreign.id);
    });

    it('leaves archived vouchers out until they are restored', async () => {
      const v = await made();
      expect(await idsOf('saleA')).toContain(v.id);
      const archived = voucherSchema.parse(
        json((await patch('owner', v, { status: 'archived' })).text),
      );
      expect(await idsOf('saleA')).not.toContain(v.id);
      expect((await patch('owner', archived, { status: 'active' })).status).toBe(200);
      expect(await idsOf('saleA')).toContain(v.id);
    });

    it('masks a phone number inside the name', async () => {
      const v = await made('owner', { name: `Goi ${suffix()} sdt 0912345678` });
      const reply = await call('saleA', 'GET', '/voucher-options');
      expect(reply.text).not.toContain('0912345678');
      const items = voucherOptionListSchema.parse(json(reply.text)).items;
      expect(items.find((item) => item.id === v.id)?.name).toBe(maskPhonesInText(v.name));
    });
  });

  describe('create, read, list', () => {
    it('round-trips a voucher and sorts active before archived', async () => {
      const v = await made('owner', { validDays: 90, sortOrder: 7 });
      expect(v).toMatchObject({
        status: 'active',
        version: 1,
        faceValueVnd: 1_000_000,
        salePriceVnd: 900_000,
        validDays: 90,
        sortOrder: 7,
        warnings: [],
      });
      expect((await made('owner')).validDays).toBeNull();
      const gone = await made();
      expect((await patch('owner', gone, { status: 'archived' })).status).toBe(200);
      const list = json((await call('owner', 'GET', '/vouchers?includeArchived=true')).text)
        .items as Voucher[];
      const ids = list.map((i) => voucherSchema.parse(i).id);
      expect(ids).toContain(v.id);
      expect(ids.indexOf(v.id)).toBeLessThan(ids.indexOf(gone.id));
      const active = json((await call('owner', 'GET', '/vouchers')).text).items as { id: string }[];
      expect(active.map((i) => i.id)).not.toContain(gone.id);
      expect((await call('owner', 'GET', '/vouchers?includeArchived=x')).status).toBe(400);
    });

    it('rejects bad bodies with 400', async () => {
      const bad = async (extra: Record<string, unknown>) =>
        codeOf(
          await call('owner', 'POST', '/vouchers', {
            name: `V ${suffix()}`,
            faceValueVnd: 1000,
            salePriceVnd: 900,
            ...extra,
          }),
        );
      expect(codeOf(await call('owner', 'POST', '/vouchers', {}))).toBe('400 BAD_REQUEST');
      expect(await bad({ name: '' })).toBe('400 BAD_REQUEST');
      expect(await bad({ faceValueVnd: 0 })).toBe('400 BAD_REQUEST');
      expect(await bad({ salePriceVnd: 2_147_483_648 })).toBe('400 BAD_REQUEST');
      expect(await bad({ validDays: 0 })).toBe('400 BAD_REQUEST');
      expect(await bad({ validDays: 3651 })).toBe('400 BAD_REQUEST');
      expect(await bad({ unknown: 1 })).toBe('400 BAD_REQUEST');
      const v = await made();
      expect((await call('owner', 'PATCH', `/vouchers/${v.id}`, { version: 1 })).status).toBe(400);
    });

    it('a sale price above the face value is created with a warning', async () => {
      const v = await made('owner', { faceValueVnd: 500_000, salePriceVnd: 600_000 });
      expect(v.warnings).toEqual(['SALE_PRICE_ABOVE_FACE_VALUE']);
      const same = await made('owner', { faceValueVnd: 500_000, salePriceVnd: 500_000 });
      expect(same.warnings).toEqual([]);
      const fixed = voucherSchema.parse(
        json((await patch('owner', v, { salePriceVnd: 400_000 })).text),
      );
      expect(fixed.warnings).toEqual([]);
      const listed = (json((await call('owner', 'GET', '/vouchers')).text).items as Voucher[]).find(
        (i) => i.id === v.id,
      );
      expect(listed?.warnings).toEqual([]);
    });
  });

  describe('names, versions, archive and restore', () => {
    it('names are unique in any case among active vouchers; an archived name is reusable', async () => {
      const v = await made('owner', { name: `Trat ${suffix()}` });
      const dup = await call('owner', 'POST', '/vouchers', {
        name: v.name.toUpperCase(),
        faceValueVnd: 1000,
        salePriceVnd: 1000,
      });
      expect(codeOf(dup)).toBe('409 VOUCHER_NAME_TAKEN');
      expect(await countNamed(ta, v.name.toUpperCase())).toBe(0);
      const archived = await patch('owner', v, { status: 'archived' });
      const again = await made('owner', { name: v.name });
      expect(again.id).not.toBe(v.id);
      const restore = await patch('owner', voucherSchema.parse(json(archived.text)), {
        status: 'active',
      });
      expect(codeOf(restore)).toBe('409 VOUCHER_NAME_TAKEN');
      const other = await made();
      expect(codeOf(await patch('owner', other, { name: v.name.toUpperCase() }))).toBe(
        '409 VOUCHER_NAME_TAKEN',
      );
    });

    it('a stale version is 409; an archived voucher accepts only a restore', async () => {
      const v = await made();
      const ok = voucherSchema.parse(
        json((await patch('owner', v, { name: `N ${suffix()}`, validDays: 30 })).text),
      );
      expect(ok).toMatchObject({ version: 2, validDays: 30 });
      expect(codeOf(await patch('owner', v, { sortOrder: 9 }))).toBe('409 VERSION_CONFLICT');
      const cleared = voucherSchema.parse(
        json((await patch('owner', ok, { validDays: null })).text),
      );
      expect(cleared.validDays).toBeNull();
      const archived = voucherSchema.parse(
        json((await patch('owner', cleared, { status: 'archived' })).text),
      );
      expect(archived).toMatchObject({ status: 'archived', version: 4 });
      expect(codeOf(await patch('owner', archived, { name: 'Moi' }))).toBe('409 VOUCHER_ARCHIVED');
      expect(codeOf(await patch('owner', archived, { salePriceVnd: 5 }))).toBe(
        '409 VOUCHER_ARCHIVED',
      );
      const restored = voucherSchema.parse(
        json((await patch('owner', archived, { status: 'active' })).text),
      );
      expect(restored).toMatchObject({ status: 'active', version: 5, name: ok.name });
      expect((await patch('owner', restored, { status: 'active', name: 'x' })).status).toBe(400);
    });

    it('a body equal to the current state writes nothing: no version bump, no audit row', async () => {
      const v = await made('owner', { sortOrder: 4 });
      const before = (await audits(ta, v.id)).length;
      const same = await patch('owner', v, { sortOrder: 4, name: v.name });
      expect(voucherSchema.parse(json(same.text))).toMatchObject({ version: 1 });
      expect((await audits(ta, v.id)).length).toBe(before);
    });
  });

  describe('audit', () => {
    it('holds the action and column codes only, and shares the write transaction', async () => {
      const v = await made('owner', {
        name: `Bi mat ${MARKER}`,
        faceValueVnd: 777_000,
        salePriceVnd: 555_000,
        validDays: 60,
      });
      const updated = voucherSchema.parse(
        json((await patch('owner', v, { name: `Doi ${MARKER}`, sortOrder: 3 })).text),
      );
      const archived = voucherSchema.parse(
        json((await patch('owner', updated, { status: 'archived' })).text),
      );
      await patch('owner', archived, { status: 'active' });
      const rows = await audits(ta, v.id);
      expect(rows.map((r) => r.after.action)).toEqual([
        'created',
        'updated',
        'archived',
        'restored',
      ]);
      expect(new Set(rows[0]!.after.fieldCodes as string[])).toEqual(
        new Set(['name', 'face_value_vnd', 'sale_price_vnd', 'valid_days']),
      );
      expect(new Set(rows[1]!.after.fieldCodes as string[])).toEqual(
        new Set(['name', 'sort_order']),
      );
      expect(rows[2]!.after.fieldCodes).toEqual(['status']);
      expect(rows[3]!.after.fieldCodes).toEqual(['status']);
      for (const row of rows)
        expect(Object.keys(row.after).sort()).toEqual(['action', 'fieldCodes']);
      const text = JSON.stringify(rows);
      for (const secret of [MARKER, '777000', '555000']) {
        expect(text).not.toContain(secret);
        expect(logs.join('\n')).not.toContain(secret);
      }
      const failing = vi
        .spyOn(server.app.get(AuditWriter), 'record')
        .mockRejectedValueOnce(new Error('audit failed'));
      const name = `Rollback ${suffix()}`;
      try {
        const reply = await call('owner', 'POST', '/vouchers', {
          name,
          faceValueVnd: 1000,
          salePriceVnd: 900,
        });
        expect(reply.status).toBe(500);
      } finally {
        failing.mockRestore();
      }
      expect(await countNamed(ta, name)).toBe(0);
    });
  });

  describe(`at most ${VOUCHER_MAX} active vouchers`, () => {
    it('two concurrent creates at the edge: one wins; archive frees a slot; restore re-checks', async () => {
      const owner = actors.ownerC.userId;
      await withTenant(tc, (tx) =>
        tx.execute(sql`INSERT INTO vouchers (id, tenant_id, name, face_value_vnd, sale_price_vnd,
          created_by, updated_by)
        SELECT gen_random_uuid(), ${tc}::uuid, 'Fill ' || n, 1000, 1000, ${owner}::uuid, ${owner}::uuid
        FROM generate_series(1, ${VOUCHER_MAX - 2}) AS n`),
      );
      const first = await made('ownerC');
      const attempt = () =>
        call('ownerC', 'POST', '/vouchers', {
          name: `Edge ${suffix()}`,
          faceValueVnd: 1000,
          salePriceVnd: 900,
        });
      const replies = await Promise.all([attempt(), attempt()]);
      expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(codeOf(replies.find((r) => r.status === 409)!)).toBe('409 VOUCHER_LIMIT_REACHED');
      expect(codeOf(await attempt())).toBe('409 VOUCHER_LIMIT_REACHED');
      const archived = voucherSchema.parse(
        json((await patch('ownerC', first, { status: 'archived' })).text),
      );
      expect((await attempt()).status).toBe(201);
      expect(codeOf(await patch('ownerC', archived, { status: 'active' }))).toBe(
        '409 VOUCHER_LIMIT_REACHED',
      );
    }, 60_000);
  });
});
