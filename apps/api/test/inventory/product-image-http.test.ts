// S28-02b: product image upload, replace and remove over real HTTP/RLS with an in-memory
// BrandingStorage (S3 calls spied, the byte checks real). Permission ordering (inventory.manage
// `all`, plan), one audit row per real change with the column code only, storage cleanup.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { PLAN_FEATURE_INVENTORY, productPageSchema, productSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import sharp from 'sharp';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { InventoryModule } from '../../src/modules/inventory/inventory.module.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { BrandingStorage } from '../../src/platform/storage/branding-storage.js';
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

type Key = 'owner' | 'mgrA' | 'doctor' | 'sale' | 'ownerB' | 'ownerC';
const ROOT = '/inventory/products';
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;
const objects = new Map<string, Uint8Array>();
const logs: string[] = [];
const hosts: Record<string, string> = {};
const HOST = {
  a: `pimg-${uuidv7()}.spa.localhost`,
  b: `pimg-b-${uuidv7()}.spa.localhost`,
  c: `pimg-c-${uuidv7()}.spa.localhost`,
};
const actors = {} as Record<Key, SignedIn>;
let server: Server;
let ta: string;

const call = (key: Key, method: string, path: string, payload?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'ownerB' ? HOST.b : key === 'ownerC' ? HOST.c : HOST.a}:${server.port}`,
    path,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    },
  );
const png = (width = 600, height = 400) =>
  sharp({ create: { width, height, channels: 3, background: '#b6457f' } })
    .png()
    .toBuffer();
const reads = () => [...objects.keys()].filter((k) => !k.includes('/uploads/')).sort();
const suffix = () => uuidv7().slice(-12);
async function made(extra: Record<string, unknown> = {}) {
  const reply = await call('owner', 'POST', ROOT, {
    code: `P-${suffix()}`,
    name: `Serum ${suffix()}`,
    kind: 'consumable',
    baseUnit: 'ml',
    ...extra,
  });
  expect(reply.status, reply.text).toBe(201);
  return productSchema.parse(json(reply.text));
}
/** A slot plus its uploaded bytes (what the browser would POST to the presigned URL). */
async function uploaded(bytes: Uint8Array | undefined, key: Key = 'owner') {
  const slot = await call(key, 'POST', `${ROOT}/image-uploads`, { contentType: 'image/png' });
  expect(slot.status, slot.text).toBe(200);
  expect(slot.headers['cache-control']).toBe('no-store');
  const { uploadKey } = json(slot.text) as { uploadKey: string };
  if (bytes) objects.set(uploadKey, bytes);
  return uploadKey;
}
const associate = (
  p: { id: string; version: number },
  uploadKey: string,
  expectedVersion = p.version,
  key: Key = 'owner',
) => call(key, 'POST', `${ROOT}/${p.id}/image`, { uploadKey, expectedVersion });
const remove = (p: { id: string; version: number }, expectedVersion = p.version) =>
  call('owner', 'POST', `${ROOT}/${p.id}/image/remove`, { expectedVersion });
const keyOf = (id: string) =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ key: string | null }>(
      sql`SELECT image_key AS "key" FROM products WHERE id = ${id}::uuid`,
    );
    return rows[0]!.key;
  });
const audits = (id: string) =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ after: Record<string, unknown> }>(
      sql`SELECT after FROM audit_logs WHERE action = 'inventory.product_changed'
      AND object_id = ${id}::uuid ORDER BY created_at, id`,
    );
    return rows.map((r) => r.after);
  });
const parse = (text: string) => productSchema.parse(json(text));

beforeAll(async () => {
  const [tb, tc] = [await createTestTenant(), await createTestTenant()];
  ta = await createTestTenant();
  Object.assign(hosts, { [HOST.a]: ta, [HOST.b]: tb, [HOST.c]: tc });
  const withInventory = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  const without = await createTestPlan(3, 10, { features: [] });
  for (const tenantId of [ta, tb, tc]) {
    await insertSubscription(tenantId, {
      planId: tenantId === tc ? without : withInventory,
      branchQuota: 3,
      userQuota: 10,
    });
    const a = uuidv7();
    await withTenant(tenantId, (tx) => tx.insert(branches).values({ id: a, tenantId, name: 'A' }));
    const ids = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
    const plan =
      tenantId === ta
        ? ([
            ['owner', 'owner'],
            ['mgrA', 'manager'],
            ['doctor', 'doctor'],
            ['sale', 'sale'],
          ] as const)
        : tenantId === tb
          ? ([['ownerB', 'owner']] as const)
          : ([['ownerC', 'owner']] as const);
    for (const [key, role] of plan) {
      actors[key] = await signedIn(tenantId, `Staff ${key}`);
      await withTenant(tenantId, (tx) =>
        tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key].userId,
          roleId: ids[role],
          branchId: role === 'owner' ? null : a,
        }),
      );
    }
  }
  const app = await createApp(
    config,
    createLogger('debug', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? ta,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  const storage = app.select(InventoryModule).get(BrandingStorage, { strict: true });
  vi.spyOn(storage, 'available', 'get').mockReturnValue(true);
  vi.spyOn(storage, 'createPortalUpload').mockImplementation(async (tenantId, kind) => {
    expect(kind).toBe('product');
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
  await server?.app.close();
  await closeDatabase();
});

describe('product image', () => {
  it('upload then associate: one audit row, signed URL, version + 1, nothing secret logged', async () => {
    const p = await made();
    expect(p).toMatchObject({ hasImage: false, imageUrl: null });
    const upload = await uploaded(await png());
    const reply = await associate(p, upload);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(json(reply.text)).not.toHaveProperty('imageKey');
    const after = parse(reply.text);
    expect(after).toMatchObject({ hasImage: true, version: p.version + 1 });
    expect(after.imageUrl).toContain('X-Amz-Signature=');
    const key = (await keyOf(p.id))!;
    expect(key).toMatch(new RegExp(`^tenants/${ta}/portal/[0-9a-f-]{36}\\.png$`));
    expect(objects.has(upload)).toBe(false);
    expect(reads()).toContain(key);
    const rows = await audits(p.id);
    expect(rows).toEqual([
      { action: 'create', fields: ['code', 'name', 'kind', 'base_unit'] },
      { action: 'update', fields: ['image_key'] },
    ]);
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(logs.join('\n')).not.toContain(key);
    expect(logs.join('\n')).not.toContain('X-Amz-Signature');
    const got = await call('owner', 'GET', `${ROOT}/${p.id}`);
    expect(parse(got.text)).toEqual(after);
  });

  it('replacing deletes the old object; remove clears the key; a second remove is a no-op', async () => {
    const p = await made();
    const first = parse((await associate(p, await uploaded(await png()))).text);
    const oldKey = (await keyOf(p.id))!;
    const second = parse((await associate(first, await uploaded(await png(800, 500)))).text);
    expect(objects.has(oldKey)).toBe(false);
    const newKey = (await keyOf(p.id))!;
    expect(newKey).not.toBe(oldKey);
    expect(second.version).toBe(p.version + 2);
    const removed = await remove(second);
    expect(removed.status, removed.text).toBe(200);
    const cleared = parse(removed.text);
    expect(cleared).toMatchObject({ hasImage: false, imageUrl: null, version: p.version + 3 });
    expect(await keyOf(p.id)).toBeNull();
    expect(objects.has(newKey)).toBe(false);
    const again = await remove(cleared);
    expect(again.status, again.text).toBe(200);
    expect(parse(again.text).version).toBe(cleared.version);
    expect((await audits(p.id)).length).toBe(1 + 3);
    // The same upload key cannot be used twice: its slot was deleted by the first association.
    const slot = await uploaded(await png());
    const attached = parse((await associate(cleared, slot)).text);
    expect(codeOf(await associate(attached, slot))).toBe('409 PRODUCT_IMAGE_NOT_UPLOADED');
    expect(parse((await call('owner', 'GET', `${ROOT}/${p.id}`)).text).version).toBe(
      attached.version,
    );
    expect((await audits(p.id)).length).toBe(1 + 4);
  });

  it('rejects a foreign key (400), a missing upload (409) and bad bytes (422, slot deleted)', async () => {
    const p = await made();
    const foreign = `tenants/${uuidv7()}/portal/uploads/${uuidv7()}`;
    objects.set(foreign, await png());
    expect(codeOf(await associate(p, foreign))).toBe('400 PRODUCT_IMAGE_INVALID');
    expect(objects.has(foreign)).toBe(true);
    expect(codeOf(await associate(p, await uploaded(undefined)))).toBe(
      '409 PRODUCT_IMAGE_NOT_UPLOADED',
    );
    const before = reads();
    for (const bytes of [
      Buffer.from('not an image'),
      await png(599, 400),
      await png(600, 399),
      Buffer.alloc(3 * 1024 * 1024 + 1),
    ]) {
      const upload = await uploaded(bytes);
      expect(codeOf(await associate(p, upload))).toBe('422 PRODUCT_IMAGE_INVALID');
      expect(objects.has(upload)).toBe(false);
    }
    expect(reads()).toEqual(before);
    expect(await keyOf(p.id)).toBeNull();
    expect((await audits(p.id)).length).toBe(1);
  });

  it('stale version is 409 (also when archived), archived is 409, a bad id is 404', async () => {
    const p = await made();
    const before = reads();
    expect(codeOf(await associate(p, await uploaded(await png()), p.version + 1))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(codeOf(await remove(p, p.version + 1))).toBe('409 VERSION_CONFLICT');
    const archivedReply = await call('owner', 'POST', `${ROOT}/${p.id}/archive`);
    const archived = parse(archivedReply.text);
    expect(codeOf(await associate(archived, await uploaded(await png()), p.version))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(codeOf(await associate(archived, await uploaded(await png())))).toBe(
      '409 PRODUCT_ARCHIVED',
    );
    expect(codeOf(await remove(archived))).toBe('409 PRODUCT_ARCHIVED');
    expect(reads()).toEqual(before);
    for (const id of ['not-a-uuid', uuidv7()]) {
      expect(
        codeOf(
          await call('owner', 'POST', `${ROOT}/${id}/image`, {
            uploadKey: await uploaded(await png()),
            expectedVersion: 1,
          }),
        ),
      ).toBe('404 NOT_FOUND');
      expect(
        codeOf(await call('owner', 'POST', `${ROOT}/${id}/image/remove`, { expectedVersion: 1 })),
      ).toBe('404 NOT_FOUND');
    }
    expect(codeOf(await call('owner', 'POST', `${ROOT}/${p.id}/image`, { uploadKey: 'x' }))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await call('owner', 'POST', `${ROOT}/image-uploads`, { contentType: 'x' }))).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('a failed put or a failed write transaction deletes the new object and keeps the old', async () => {
    const p = await made();
    const withImage = parse((await associate(p, await uploaded(await png()))).text);
    const oldKey = (await keyOf(p.id))!;
    const before = reads();
    const storage = server.app.select(InventoryModule).get(BrandingStorage, { strict: true });
    // A one-shot rejection on the existing spy (restoring it would drop the in-memory storage).
    vi.mocked(storage.putPortalAsset).mockRejectedValueOnce(new Error('storage down'));
    expect((await associate(withImage, await uploaded(await png()))).status).toBe(500);
    expect(reads()).toEqual(before);
    const failingAudit = vi
      .spyOn(server.app.get(AuditWriter), 'record')
      .mockRejectedValueOnce(new Error('audit failed'));
    try {
      expect((await associate(withImage, await uploaded(await png()))).status).toBe(500);
    } finally {
      failingAudit.mockRestore();
    }
    expect(reads()).toEqual(before);
    expect(await keyOf(p.id)).toBe(oldKey);
    expect(objects.has(oldKey)).toBe(true);
    expect((await audits(p.id)).length).toBe(2);
  });

  it('four permission cases on all three routes', async () => {
    const p = await made();
    const foreign = parse(
      (
        await call('ownerB', 'POST', ROOT, {
          code: `P-${suffix()}`,
          name: 'Other',
          kind: 'consumable',
          baseUnit: 'ml',
        })
      ).text,
    );
    const routes = (id: string): [string, unknown][] => [
      [`${ROOT}/image-uploads`, { contentType: 'image/png' }],
      [`${ROOT}/${id}/image`, { uploadKey: 'x', expectedVersion: 1 }],
      [`${ROOT}/${id}/image/remove`, { expectedVersion: 1 }],
    ];
    for (const key of ['sale', 'mgrA', 'doctor'] as const)
      for (const [path, body] of routes(p.id))
        expect(codeOf(await call(key, 'POST', path, body)), `${key} ${path}`).toBe(
          '403 PERMISSION_DENIED',
        );
    expect((await call('owner', 'POST', routes(p.id)[0]![0], routes(p.id)[0]![1])).status).toBe(
      200,
    );
    expect((await remove(p)).status).toBe(200);
    for (const [path, body] of routes(foreign.id).slice(1))
      expect(codeOf(await call('owner', 'POST', path, body))).toBe('404 NOT_FOUND');
    for (const [path, body] of routes(p.id))
      expect(codeOf(await call('ownerC', 'POST', path, body))).toBe('403 INVENTORY_DISABLED');
    expect(await keyOf(p.id)).toBeNull();
  });

  it('readers without manage see imageUrl but not the sale price; lists never carry the key', async () => {
    const retail = await made({ kind: 'retail', salePriceVnd: 150000, code: `R-${suffix()}` });
    const withImage = parse((await associate(retail, await uploaded(await png()))).text);
    expect(withImage.salePriceVnd).toBe(150000);
    const doctor = await call('doctor', 'GET', `${ROOT}/${retail.id}`);
    expect(doctor.status, doctor.text).toBe(200);
    expect(json(doctor.text)).not.toHaveProperty('salePriceVnd');
    expect(json(doctor.text)).not.toHaveProperty('imageKey');
    expect(parse(doctor.text)).toMatchObject({ hasImage: true });
    expect(parse(doctor.text).imageUrl).toContain('X-Amz-Signature=');
    for (const key of ['owner', 'doctor'] as const) {
      const list = await call(key, 'GET', `${ROOT}?status=all&q=${retail.code}`);
      expect(list.status, list.text).toBe(200);
      expect(list.text).not.toContain('imageKey');
      const item = productPageSchema.parse(json(list.text)).items.find((i) => i.id === retail.id)!;
      expect(item).toMatchObject({ hasImage: true });
      expect(item.imageUrl).toContain('X-Amz-Signature=');
    }
    const plain = await call('owner', 'GET', `${ROOT}?q=${retail.code}`);
    expect(plain.text).not.toContain('imageKey');
  });
});
