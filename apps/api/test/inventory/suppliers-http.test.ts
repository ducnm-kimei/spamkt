// S8-07b: real HTTP/RLS, tenant-wide supplier catalogue and business-contact audit privacy.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { PLAN_FEATURE_INVENTORY, supplierPageSchema, supplierSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'mgrA' | 'mgrB' | 'doctor' | 'sale' | 'tech' | 'ownerB' | 'ownerC' | 'saleC';
let server: Server;
let ta: string;
let tb: string;
let tc: string;
const actors = {} as Record<Key, SignedIn>;
const logs: string[] = [];
const hosts: Record<string, string> = {};
const HOST = {
  a: `sup-${uuidv7()}.spa.localhost`,
  b: `sup-b-${uuidv7()}.spa.localhost`,
  c: `sup-c-${uuidv7()}.spa.localhost`,
};
const ROOT = '/inventory/suppliers';
const suffix = () => uuidv7().slice(-12);
const body = (extra: Record<string, unknown> = {}) => ({ name: `Supplier ${suffix()}`, ...extra });
const call = (key: Key, method: string, path = ROOT, payload?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'ownerB' ? HOST.b : key.endsWith('C') ? HOST.c : HOST.a}:${server.port}`,
    path,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    },
  );
async function created(extra: Record<string, unknown> = {}, key: Key = 'owner') {
  const reply = await call(key, 'POST', ROOT, body(extra));
  expect(reply.status, reply.text).toBe(201);
  expect(reply.headers['cache-control']).toBe('no-store');
  return supplierSchema.parse(json(reply.text));
}
async function get(id: string, key: Key = 'owner') {
  const reply = await call(key, 'GET', `${ROOT}/${id}`);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return supplierSchema.parse(json(reply.text));
}
async function page(query = '', key: Key = 'owner') {
  const reply = await call(key, 'GET', `${ROOT}${query}`);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return supplierPageSchema.parse(json(reply.text));
}
const audits = (id: string) =>
  withTenant(
    ta,
    async (tx) =>
      (
        await tx.execute<{
          after: Record<string, unknown>;
          actorId: string;
          objectType: string;
        }>(sql`SELECT after, actor_id::text AS "actorId", object_type AS "objectType" FROM audit_logs
  WHERE action = 'inventory.supplier_changed' AND object_id = ${id}::uuid ORDER BY created_at, id`)
      ).rows,
  );
const writes = (id: string): [string, string, unknown?][] => [
  ['POST', ROOT, body()],
  ['PATCH', `${ROOT}/${id}`, { expectedVersion: 1, name: 'Changed' }],
  ['POST', `${ROOT}/${id}/archive`],
  ['POST', `${ROOT}/${id}/restore`],
];

beforeAll(async () => {
  [ta, tb, tc] = await Promise.all([createTestTenant(), createTestTenant(), createTestTenant()]);
  Object.assign(hosts, { [HOST.a]: ta, [HOST.b]: tb, [HOST.c]: tc });
  const inventoryPlan = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  const emptyPlan = await createTestPlan(3, 10, { features: [] });
  for (const tenantId of [ta, tb, tc]) {
    await insertSubscription(tenantId, {
      planId: tenantId === tc ? emptyPlan : inventoryPlan,
      branchQuota: 3,
      userQuota: 10,
    });
    const a = uuidv7();
    const b = uuidv7();
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values([
        { id: a, tenantId, name: 'Branch A' },
        { id: b, tenantId, name: 'Branch B' },
      ]),
    );
    const ids = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
    const assignments =
      tenantId === ta
        ? ([
            ['owner', 'owner'],
            ['mgrA', 'manager'],
            ['mgrB', 'manager'],
            ['doctor', 'doctor'],
            ['sale', 'sale'],
            ['tech', 'technician'],
          ] as const)
        : tenantId === tb
          ? ([['ownerB', 'owner']] as const)
          : ([
              ['ownerC', 'owner'],
              ['saleC', 'sale'],
            ] as const);
    for (const [key, role] of assignments) {
      actors[key] = await signedIn(tenantId, `Staff ${key}`);
      await withTenant(tenantId, (tx) =>
        tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key].userId,
          roleId: ids[role],
          branchId: role === 'owner' ? null : key === 'mgrB' ? b : a,
        }),
      );
    }
  }
  const app = await createApp(
    config,
    createLogger('warn', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? ta,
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

describe('inventory suppliers', () => {
  it('four cases: readers see the shared catalogue, denied users get 403, foreign tenants see 404', async () => {
    const s = await created();
    expect(s).toMatchObject({
      contactName: null,
      phoneE164: null,
      email: null,
      note: null,
      status: 'active',
      archivedAt: null,
      version: 1,
    });
    for (const key of ['owner', 'mgrA', 'mgrB', 'doctor'] as const) {
      expect((await page('', key)).items.map((i) => i.id)).toContain(s.id);
      expect(await get(s.id, key)).toEqual(s);
    }
    for (const key of ['sale', 'tech'] as const)
      for (const path of [ROOT, `${ROOT}/${s.id}`, `${ROOT}/bad`])
        expect(codeOf(await call(key, 'GET', path))).toBe('403 PERMISSION_DENIED');
    expect((await page('', 'ownerB')).items.map((i) => i.id)).not.toContain(s.id);
    expect(codeOf(await call('ownerB', 'GET', `${ROOT}/${s.id}`))).toBe('404 NOT_FOUND');
    for (const [method, path, payload] of writes(s.id).slice(1))
      expect(codeOf(await call('ownerB', method, path, payload))).toBe('404 NOT_FOUND');
    for (const id of ['bad', uuidv7()]) {
      expect(codeOf(await call('owner', 'GET', `${ROOT}/${id}`))).toBe('404 NOT_FOUND');
      for (const [method, path, payload] of writes(id).slice(1))
        expect(codeOf(await call('owner', method, path, payload))).toBe('404 NOT_FOUND');
    }
    expect(await get(s.id)).toEqual(s);
    expect(await audits(s.id)).toHaveLength(1);
  });

  it('requires manage all on every write before parsing and preserves rows and audits on denial', async () => {
    const s = await created();
    const before = await audits(s.id);
    for (const key of ['mgrA', 'mgrB', 'doctor', 'sale', 'tech'] as const)
      for (const [method, path] of writes(s.id))
        expect(codeOf(await call(key, method, path, { invalid: true })), `${key} ${path}`).toBe(
          '403 PERMISSION_DENIED',
        );
    expect(await get(s.id)).toEqual(s);
    expect(await audits(s.id)).toEqual(before);
  });

  it('checks permission before the plan and the plan before body, id or query validation', async () => {
    const routes: [string, string][] = [
      ['GET', `${ROOT}?status=bad`],
      ['GET', `${ROOT}/bad`],
      ...writes('bad').map(([m, p]): [string, string] => [m, p]),
    ];
    for (const [method, path] of routes) {
      expect(
        codeOf(
          await call('ownerC', method, path, method === 'GET' ? undefined : { invalid: true }),
        ),
      ).toBe('403 INVENTORY_DISABLED');
      expect(
        codeOf(await call('saleC', method, path, method === 'GET' ? undefined : { invalid: true })),
      ).toBe('403 PERMISSION_DENIED');
    }
  });

  it('clears nullable fields, rejects stale versions and leaves no-ops untouched', async () => {
    const s = await created({
      note: 'Initial',
      contactName: 'Contact',
      phoneE164: '+84901234567',
      email: 'contact@example.com',
    });
    const noop = await call('owner', 'PATCH', `${ROOT}/${s.id}`, {
      expectedVersion: 1,
      name: s.name,
      note: s.note,
    });
    expect(noop.status, noop.text).toBe(200);
    expect(supplierSchema.parse(json(noop.text))).toEqual(s);
    expect(await audits(s.id)).toHaveLength(1);
    for (const patch of [
      {},
      { expectedVersion: 1 },
      { expectedVersion: 1, name: null },
      { expectedVersion: 1, status: 'archived' },
      { expectedVersion: 1, phoneE164: '0901234567' },
    ])
      expect(codeOf(await call('owner', 'PATCH', `${ROOT}/${s.id}`, patch))).toBe(
        '400 BAD_REQUEST',
      );
    const reply = await call('owner', 'PATCH', `${ROOT}/${s.id}`, {
      expectedVersion: 1,
      note: null,
      contactName: null,
      phoneE164: null,
      email: null,
    });
    expect(reply.status, reply.text).toBe(200);
    expect(await get(s.id)).toMatchObject({
      note: null,
      contactName: null,
      phoneE164: null,
      email: null,
      version: 2,
    });
    expect(
      codeOf(await call('owner', 'PATCH', `${ROOT}/${s.id}`, { expectedVersion: 1, note: null })),
    ).toBe('409 VERSION_CONFLICT');
    expect((await audits(s.id)).map((a) => a.after)).toEqual([
      { action: 'create', fields: ['name', 'contact_name', 'phone_e164', 'email', 'note'] },
      { action: 'update', fields: ['contact_name', 'phone_e164', 'email', 'note'] },
    ]);
  });

  it('archives and restores idempotently, filters status and has no DELETE route', async () => {
    const s = await created();
    const reply = await call('owner', 'POST', `${ROOT}/${s.id}/archive`);
    expect(reply.status, reply.text).toBe(200);
    const gone = supplierSchema.parse(json(reply.text));
    expect(gone).toMatchObject({ status: 'archived', version: 2 });
    expect(gone.archivedAt).toMatch(/Z$/);
    expect(
      supplierSchema.parse(json((await call('owner', 'POST', `${ROOT}/${s.id}/archive`)).text)),
    ).toEqual(gone);
    expect((await page()).items.map((i) => i.id)).not.toContain(s.id);
    expect((await page('?status=archived')).items.map((i) => i.id)).toContain(s.id);
    expect((await page('?status=all')).items.map((i) => i.id)).toContain(s.id);
    const restored = await call('owner', 'POST', `${ROOT}/${s.id}/restore`);
    expect(restored.status, restored.text).toBe(200);
    const live = supplierSchema.parse(json(restored.text));
    expect(live).toMatchObject({ status: 'active', version: 3, archivedAt: null });
    expect(
      supplierSchema.parse(json((await call('owner', 'POST', `${ROOT}/${s.id}/restore`)).text)),
    ).toEqual(live);
    expect(codeOf(await call('owner', 'DELETE', `${ROOT}/${s.id}`))).toBe('404 NOT_FOUND');
    expect((await audits(s.id)).map((a) => a.after)).toEqual([
      { action: 'create', fields: ['name'] },
      { action: 'archive', fields: ['status'] },
      { action: 'restore', fields: ['status'] },
    ]);
    expect(
      (await audits(s.id)).every(
        (a) => a.actorId === actors.owner.userId && a.objectType === 'supplier',
      ),
    ).toBe(true);
  });

  it('returns full contacts to a doctor and never stores their values in audit, outbox or logs', async () => {
    const marker = `PRIVATE-${suffix()}`;
    const first = {
      name: `${marker}-name`,
      contactName: `${marker}-contact`,
      phoneE164: '+84901234567',
      email: `${marker}@example.com`,
      note: `${marker}-note`,
    };
    const s = await created(first);
    expect(await get(s.id, 'doctor')).toMatchObject(first);
    const next = {
      name: `${marker}-next`,
      contactName: `${marker}-next-contact`,
      phoneE164: '+84907654321',
      email: `${marker}-next@example.com`,
      note: `${marker}-next-note`,
    };
    const reply = await call('owner', 'PATCH', `${ROOT}/${s.id}`, { expectedVersion: 1, ...next });
    expect(reply.status, reply.text).toBe(200);
    expect(await get(s.id, 'doctor')).toMatchObject(next);
    const stored = await withTenant(ta, async (tx) => ({
      audit: (
        await tx.execute(sql`SELECT after::text FROM audit_logs WHERE object_id = ${s.id}::uuid`)
      ).rows,
      outbox: (await tx.execute(sql`SELECT payload::text FROM outbox_events`)).rows,
    }));
    for (const value of [...Object.values(first), ...Object.values(next)]) {
      expect(JSON.stringify(stored)).not.toContain(value);
      expect(logs.join('')).not.toContain(value);
    }
    expect((await audits(s.id)).map((a) => a.after)).toEqual([
      { action: 'create', fields: ['name', 'contact_name', 'phone_e164', 'email', 'note'] },
      { action: 'update', fields: ['name', 'contact_name', 'phone_e164', 'email', 'note'] },
    ]);
  });

  it('rolls back creations, updates and archival when the audit write fails', async () => {
    const name = `FAIL-${suffix()}`;
    const spy = vi.spyOn(server.app.get(AuditWriter), 'record');
    try {
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      expect((await call('owner', 'POST', ROOT, body({ name }))).status).toBe(500);
      expect(
        await withTenant(
          ta,
          async (tx) => (await tx.execute(sql`SELECT id FROM suppliers WHERE name = ${name}`)).rows,
        ),
      ).toEqual([]);
      const s = await created();
      for (const [method, path, payload] of writes(s.id).slice(1, 3)) {
        spy.mockRejectedValueOnce(new Error('INJECTED'));
        expect((await call('owner', method, path, payload)).status).toBe(500);
        expect(await get(s.id)).toEqual(s);
        expect(await audits(s.id)).toHaveLength(1);
      }
      expect((await call('owner', 'POST', `${ROOT}/${s.id}/archive`)).status).toBe(200);
      const archived = await get(s.id);
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      expect((await call('owner', 'POST', `${ROOT}/${s.id}/restore`)).status).toBe(500);
      expect(await get(s.id)).toEqual(archived);
      expect(await audits(s.id)).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('paginates by lower(name), id and rejects malformed or foreign cursors and filters', async () => {
    const marker = `Page-${suffix()}`;
    const suppliers = [];
    for (let i = 0; i < 7; i++)
      suppliers.push(await created({ name: `${marker}-${Math.floor(i / 2)}` }));
    const ids: string[] = [];
    let cursor: string | null = null;
    for (const count of [3, 3, 1]) {
      const result = await page(`?q=${marker}&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      expect(result.items).toHaveLength(count);
      ids.push(...result.items.map((s) => s.id));
      cursor = result.nextCursor;
      if (count === 3)
        expect(cursor).toBe(Buffer.from(result.items.at(-1)!.id).toString('base64url'));
    }
    expect(cursor).toBeNull();
    expect(new Set(ids).size).toBe(7);
    expect(ids).toEqual(
      suppliers
        .sort(
          (a, b) =>
            a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id),
        )
        .map((s) => s.id),
    );
    const foreign = await created({}, 'ownerB');
    for (const query of [
      'cursor=zzz',
      `cursor=${Buffer.from(foreign.id).toString('base64url')}`,
      `cursor=${Buffer.from(uuidv7()).toString('base64url')}`,
      'limit=0',
      'limit=51',
      'limit=abc',
      'limit=1.5',
      'limit=1e1',
      'status=nope',
    ])
      expect(codeOf(await call('owner', 'GET', `${ROOT}?${query}`)), query).toBe('400 BAD_REQUEST');
  });

  it('searches only names case insensitively and escapes literal wildcard characters', async () => {
    const marker = suffix();
    const literal = await created({ name: `MiXeD-${marker}%_\\`, note: `Note-${marker}` });
    await created({ name: `mixed-${marker}XX` });
    for (const q of [`mixed-${marker}%`, `${marker}%_\\`])
      expect((await page(`?q=${encodeURIComponent(q)}`)).items.map((s) => s.id)).toEqual([
        literal.id,
      ]);
    expect((await page(`?q=Note-${marker}`)).items).toEqual([]);
  });
});
