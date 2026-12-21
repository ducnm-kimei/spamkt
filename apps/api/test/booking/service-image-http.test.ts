// S28-02b: service image upload, replace and remove over real HTTP/RLS with an in-memory
// BrandingStorage (S3 calls spied, the byte checks real). booking.settings `all`, one
// `service.changed` audit row per real change with the column code only, storage cleanup.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { type BookingService, serviceSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import sharp from 'sharp';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { BookingModule } from '../../src/modules/booking/booking.module.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { BrandingStorage } from '../../src/platform/storage/branding-storage.js';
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

type Key = 'owner' | 'mgrA' | 'saleA' | 'chatOnly' | 'ownerT2';
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;
const objects = new Map<string, Uint8Array>();
const logs: string[] = [];
const hostOf: Record<string, string> = {};
const HOST = { a: `simg-${uuidv7()}.spa.localhost`, b: `simg-b-${uuidv7()}.spa.localhost` };
const actors = {} as Record<Key, SignedIn>;
let server: Server;
let ta: string;

const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(server.port, method, `${key === 'ownerT2' ? HOST.b : HOST.a}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const png = (width = 600, height = 400) =>
  sharp({ create: { width, height, channels: 3, background: '#b6457f' } })
    .png()
    .toBuffer();
const reads = () => [...objects.keys()].filter((k) => !k.includes('/uploads/')).sort();
const parse = (text: string) => serviceSchema.parse(json(text));
async function made(key: Key = 'owner') {
  const reply = await call(key, 'POST', '/services', {
    name: `Dich vu ${uuidv7().slice(-8)}`,
    durationMinutes: 60,
  });
  expect(reply.status, reply.text).toBe(201);
  return parse(reply.text);
}
/** A slot plus its uploaded bytes (what the browser would POST to the presigned URL). */
async function uploaded(bytes: Uint8Array | undefined) {
  const slot = await call('owner', 'POST', '/services/image-uploads', { contentType: 'image/png' });
  expect(slot.status, slot.text).toBe(200);
  expect(slot.headers['cache-control']).toBe('no-store');
  const { uploadKey } = json(slot.text) as { uploadKey: string };
  if (bytes) objects.set(uploadKey, bytes);
  return uploadKey;
}
const associate = (s: { id: string; version: number }, uploadKey: string, version = s.version) =>
  call('owner', 'POST', `/services/${s.id}/image`, { uploadKey, version });
const remove = (s: { id: string; version: number }, version = s.version) =>
  call('owner', 'POST', `/services/${s.id}/image/remove`, { version });
const keyOf = (id: string) =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ key: string | null }>(
      sql`SELECT image_key AS "key" FROM services WHERE id = ${id}::uuid`,
    );
    return rows[0]!.key;
  });
const audits = (id: string) =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ after: Record<string, unknown> }>(
      sql`SELECT after FROM audit_logs WHERE action = 'service.changed'
      AND object_id = ${id}::uuid ORDER BY created_at, id`,
    );
    return rows.map((r) => r.after);
  });

beforeAll(async () => {
  const tb = await createTestTenant();
  ta = await createTestTenant();
  Object.assign(hostOf, { [HOST.a]: ta, [HOST.b]: tb });
  for (const key of ['owner', 'mgrA', 'saleA', 'chatOnly'] as const)
    actors[key] = await signedIn(ta, `Staff ${key}`);
  actors.ownerT2 = await signedIn(tb, 'Staff ownerT2');
  const A = uuidv7();
  await withTenant(ta, (tx) => tx.insert(branches).values({ id: A, tenantId: ta, name: 'A' }));
  const chatRole = uuidv7();
  await withTenant(ta, async (tx) => {
    await tx.insert(roles).values({ id: chatRole, tenantId: ta, name: `Vai ${chatRole}` });
    await tx
      .insert(rolePermissions)
      .values({ tenantId: ta, roleId: chatRole, permissionKey: 'chat.view', scope: 'all' });
    const ids = await seedSystemRoles(tx, ta);
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrA', ids.manager, A],
      ['saleA', ids.sale, A],
      ['chatOnly', chatRole, null],
    ];
    for (const [key, roleId, branchId] of plan)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: actors[key].userId, roleId, branchId });
  });
  await withTenant(tb, async (tx) => {
    await tx.insert(branches).values({ id: uuidv7(), tenantId: tb, name: 'Other' });
    const ids = await seedSystemRoles(tx, tb);
    await tx.insert(userBranchRoles).values({
      tenantId: tb,
      userId: actors.ownerT2.userId,
      roleId: ids.owner,
      branchId: null,
    });
  });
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
  const storage = app.select(BookingModule).get(BrandingStorage, { strict: true });
  vi.spyOn(storage, 'available', 'get').mockReturnValue(true);
  vi.spyOn(storage, 'createPortalUpload').mockImplementation(async (tenantId, kind) => {
    expect(kind).toBe('service');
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

describe('service image', () => {
  it('upload then associate: one audit row, signed URL, version + 1, nothing secret logged', async () => {
    const s = await made();
    expect(s).toMatchObject({ hasImage: false, imageUrl: null });
    const upload = await uploaded(await png());
    const reply = await associate(s, upload);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(json(reply.text)).not.toHaveProperty('imageKey');
    const after = parse(reply.text);
    expect(after).toMatchObject({ hasImage: true, version: s.version + 1 });
    expect(after.imageUrl).toContain('X-Amz-Signature=');
    const key = (await keyOf(s.id))!;
    expect(key).toMatch(new RegExp(`^tenants/${ta}/portal/[0-9a-f-]{36}\\.png$`));
    expect(objects.has(upload)).toBe(false);
    expect(reads()).toContain(key);
    const rows = await audits(s.id);
    expect(rows.at(-1)).toEqual({ action: 'updated', fieldCodes: ['image_key'] });
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(logs.join('\n')).not.toContain(key);
    expect(logs.join('\n')).not.toContain('X-Amz-Signature');
  });

  it('replacing deletes the old object; remove clears the key; a second remove is a no-op', async () => {
    const s = await made();
    const first = parse((await associate(s, await uploaded(await png()))).text);
    const oldKey = (await keyOf(s.id))!;
    const second = parse((await associate(first, await uploaded(await png(800, 500)))).text);
    expect(objects.has(oldKey)).toBe(false);
    const newKey = (await keyOf(s.id))!;
    expect(newKey).not.toBe(oldKey);
    const removed = await remove(second);
    expect(removed.status, removed.text).toBe(200);
    const cleared = parse(removed.text);
    expect(cleared).toMatchObject({ hasImage: false, imageUrl: null, version: s.version + 3 });
    expect(await keyOf(s.id)).toBeNull();
    expect(objects.has(newKey)).toBe(false);
    const again = await remove(cleared);
    expect(again.status, again.text).toBe(200);
    expect(parse(again.text).version).toBe(cleared.version);
    expect(await audits(s.id)).toHaveLength(1 + 3);
    // The same upload key cannot be used twice: its slot was deleted by the first association.
    const slot = await uploaded(await png());
    const attached = parse((await associate(cleared, slot)).text);
    expect(codeOf(await associate(attached, slot))).toBe('409 SERVICE_IMAGE_NOT_UPLOADED');
    expect(await audits(s.id)).toHaveLength(1 + 4);
  });

  it('rejects a foreign key (400), a missing upload (409) and bad bytes (422, slot deleted)', async () => {
    const s = await made();
    const foreign = `tenants/${uuidv7()}/portal/uploads/${uuidv7()}`;
    objects.set(foreign, await png());
    expect(codeOf(await associate(s, foreign))).toBe('400 SERVICE_IMAGE_INVALID');
    expect(objects.has(foreign)).toBe(true);
    expect(codeOf(await associate(s, await uploaded(undefined)))).toBe(
      '409 SERVICE_IMAGE_NOT_UPLOADED',
    );
    const before = reads();
    for (const bytes of [
      Buffer.from('not an image'),
      await png(599, 400),
      await png(600, 399),
      Buffer.alloc(3 * 1024 * 1024 + 1),
    ]) {
      const upload = await uploaded(bytes);
      expect(codeOf(await associate(s, upload))).toBe('422 SERVICE_IMAGE_INVALID');
      expect(objects.has(upload)).toBe(false);
    }
    expect(reads()).toEqual(before);
    expect(await keyOf(s.id)).toBeNull();
    expect(await audits(s.id)).toHaveLength(1);
  });

  it('stale version is 409 (also when archived), archived is 409, a bad id is 404', async () => {
    const s = await made();
    const before = reads();
    expect(codeOf(await associate(s, await uploaded(await png()), s.version + 1))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(codeOf(await remove(s, s.version + 1))).toBe('409 VERSION_CONFLICT');
    const archived = parse(
      (
        await call('owner', 'PATCH', `/services/${s.id}`, {
          version: s.version,
          status: 'archived',
        })
      ).text,
    );
    expect(codeOf(await associate(archived, await uploaded(await png()), s.version))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(codeOf(await associate(archived, await uploaded(await png())))).toBe(
      '409 SERVICE_ARCHIVED',
    );
    expect(codeOf(await remove(archived))).toBe('409 SERVICE_ARCHIVED');
    expect(reads()).toEqual(before);
    for (const id of ['not-a-uuid', uuidv7()]) {
      expect(
        codeOf(
          await call('owner', 'POST', `/services/${id}/image`, {
            uploadKey: await uploaded(await png()),
            version: 1,
          }),
        ),
      ).toBe('404 NOT_FOUND');
      expect(
        codeOf(await call('owner', 'POST', `/services/${id}/image/remove`, { version: 1 })),
      ).toBe('404 NOT_FOUND');
    }
    expect(codeOf(await call('owner', 'POST', `/services/${s.id}/image`, { uploadKey: 'x' }))).toBe(
      '400 BAD_REQUEST',
    );
    expect(
      codeOf(await call('owner', 'POST', '/services/image-uploads', { contentType: 'x' })),
    ).toBe('400 BAD_REQUEST');
  });

  it('a failed put or a failed write transaction deletes the new object and keeps the old', async () => {
    const s = await made();
    const withImage = parse((await associate(s, await uploaded(await png()))).text);
    const oldKey = (await keyOf(s.id))!;
    const before = reads();
    const storage = server.app.select(BookingModule).get(BrandingStorage, { strict: true });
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
    expect(await keyOf(s.id)).toBe(oldKey);
    expect(objects.has(oldKey)).toBe(true);
    expect(await audits(s.id)).toHaveLength(2);
  });

  it('four permission cases on all three routes', async () => {
    const s = await made();
    const foreign = await made('ownerT2');
    const routes = (id: string): [string, unknown][] => [
      ['/services/image-uploads', { contentType: 'image/png' }],
      [`/services/${id}/image`, { uploadKey: 'x', version: 1 }],
      [`/services/${id}/image/remove`, { version: 1 }],
    ];
    for (const key of ['mgrA', 'saleA', 'chatOnly'] as const)
      for (const [path, body] of routes(s.id))
        expect(codeOf(await call(key, 'POST', path, body)), `${key} ${path}`).toBe(
          '403 PERMISSION_DENIED',
        );
    const [slot, , removePath] = routes(s.id);
    expect((await call('owner', 'POST', slot![0], slot![1])).status).toBe(200);
    expect((await call('owner', 'POST', removePath![0], removePath![1])).status).toBe(200);
    for (const [path, body] of routes(foreign.id).slice(1))
      expect(codeOf(await call('owner', 'POST', path, body))).toBe('404 NOT_FOUND');
    expect(await keyOf(s.id)).toBeNull();
  });

  it('lists carry imageUrl and hasImage for every reader and never the key', async () => {
    const s = await made();
    const withImage: BookingService = parse((await associate(s, await uploaded(await png()))).text);
    for (const key of ['owner', 'saleA'] as const) {
      const list = await call(key, 'GET', '/services');
      expect(list.status, list.text).toBe(200);
      expect(list.text).not.toContain('imageKey');
      const items = (json(list.text) as { items: BookingService[] }).items.map((i) =>
        serviceSchema.parse(i),
      );
      const item = items.find((i) => i.id === s.id)!;
      expect(item).toMatchObject({ hasImage: true });
      expect(item.imageUrl).toContain('X-Amz-Signature=');
      expect(items.every((i) => typeof i.hasImage === 'boolean' && 'imageUrl' in i)).toBe(true);
    }
    const one = await call('owner', 'PATCH', `/services/${s.id}`, {
      version: withImage.version,
      sortOrder: 3,
    });
    expect(one.status, one.text).toBe(200);
    expect(json(one.text)).not.toHaveProperty('imageKey');
    expect(parse(one.text)).toMatchObject({ hasImage: true });
    expect(await keyOf(s.id)).not.toBeNull();
  });
});
