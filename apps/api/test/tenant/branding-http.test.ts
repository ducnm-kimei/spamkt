// Tenant logo flow (S1-12f) over HTTP against the Compose MinIO: upload slot -> POST to the store ->
// confirm. The four authorization cases, tenant isolation, the stored bytes (not the declared type)
// decide, oversize/absent/duplicate/replace, signed private reads, audit atomicity and key secrecy.
import 'reflect-metadata';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import { createLogger } from '@spamkt/logger';
import { tenantProfileResponseSchema } from '@spamkt/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { tenants, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { BrandIconService } from '../../src/modules/tenant/brand-icon.service.js';
import { BrandingService } from '../../src/modules/tenant/branding.service.js';
import { TenantService } from '../../src/modules/tenant/tenant.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { BrandingStorage, LOGO_MAX_BYTES } from '../../src/platform/storage/branding-storage.js';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  config as sharedConfig,
  json,
  signedIn,
} from '../support/session-http.js';
import { realImage } from '../support/branding-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

// Browsers reach the store at the public endpoint; in the tools container that is the internal one.
const live = process.env.STORAGE_ENDPOINT === undefined ? describe.skip : describe;
const config = {
  ...sharedConfig,
  ...(sharedConfig.storage === undefined
    ? {}
    : { storage: { ...sharedConfig.storage, publicEndpoint: sharedConfig.storage.endpoint } }),
};
const HOST_A = 'logo-a.spa.localhost';
const HOST_B = 'logo-b.spa.localhost';
// Real 600x600 images: association renders the icon set from them (S23-01b).
let PNG: Buffer;
let JPEG: Buffer;
let app: Awaited<ReturnType<typeof createApp>>;
let port = 0;
let tenantA = '';
let tenantB = '';
let owner: Awaited<ReturnType<typeof signedIn>>;
let sale: Awaited<ReturnType<typeof signedIn>>;
let ownerB: Awaited<ReturnType<typeof signedIn>>;
let storage: BrandingStorage;

const call = (method: string, path: string, token?: string, body?: unknown, host = HOST_A) =>
  send(port, method, `${host}:${port}`, path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const slot = async (token = owner.token, host = HOST_A, contentType = 'image/png') => {
  const reply = await call('POST', '/tenant/logo-upload', token, { contentType }, host);
  expect(reply.status).toBe(200);
  return json(reply.text) as { url: string; fields: Record<string, string>; key: string };
};
async function put(s: { url: string; fields: Record<string, string> }, bytes: Uint8Array | string) {
  const form = new FormData();
  for (const [n, v] of Object.entries(s.fields)) form.append(n, v);
  form.append('file', new Blob([bytes as never]), 'logo.png');
  return (await fetch(s.url, { method: 'POST', body: form })).status;
}
const uploaded = async (bytes: Uint8Array | string, token = owner.token) => {
  const s = await slot(token);
  expect(await put(s, bytes)).toBe(204);
  return s.key;
};
const confirm = (key: unknown, token?: string, host = HOST_A) =>
  call('POST', '/tenant/logo', token, { key }, host);
const settings = (tid: string) =>
  withTenant(tid, async (tx) => {
    const [r] = await tx.select({ s: tenants.settings }).from(tenants).where(eq(tenants.id, tid));
    return r?.s as Record<string, unknown>;
  });
const audits = (tid: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT after::text AS j FROM audit_logs WHERE action = 'tenant.settings_changed' ORDER BY created_at, id`,
    );
    return (r.rows as { j: string }[]).map((x) => x.j);
  });

beforeAll(async () => {
  PNG = await realImage(600, 600, [31, 104, 188]);
  JPEG = await realImage(600, 600, [188, 104, 31], 'jpeg');
  tenantA = await createTestTenant('Spa logo A');
  tenantB = await createTestTenant('Spa logo B');
  bindHost(HOST_A, tenantA);
  bindHost(HOST_B, tenantB);
  owner = await signedIn(tenantA, 'Chu');
  sale = await signedIn(tenantA, 'Sale');
  ownerB = await signedIn(tenantB, 'Chu B');
  for (const [tid, who, role] of [
    [tenantA, owner, 'owner'],
    [tenantA, sale, 'sale'],
    [tenantB, ownerB, 'owner'],
  ] as const) {
    await withTenant(tid, async (tx) => {
      const ids = await seedSystemRoles(tx, tid);
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tid, userId: who.userId, branchId: null, roleId: ids[role] });
    });
  }
  await withTenant(tenantA, (tx) =>
    tx.execute(sql`UPDATE tenants SET settings = settings || '{"future":"x"}'`),
  );
  const resolver = {
    resolve: async (req: IncomingMessage) => {
      const id = { [HOST_A]: tenantA, [HOST_B]: tenantB }[(req.headers.host ?? '').split(':')[0]!];
      if (id === undefined) throw new Error('unknown host in test');
      return id;
    },
  };
  app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: resolver,
  });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
  storage = new BrandingStorage(config);
});
afterAll(async () => {
  await app?.close();
  await closeDatabase();
});

live('authorization', () => {
  it('401 anonymous, 403 without tenant.settings, for all three routes; nothing is written', async () => {
    const key = `tenants/${tenantA}/branding/uploads/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d`;
    for (const token of [undefined, sale.token]) {
      const expected = token === undefined ? '401 AUTH_UNAUTHENTICATED' : '403 PERMISSION_DENIED';
      expect(
        codeOf(await call('POST', '/tenant/logo-upload', token, { contentType: 'image/png' })),
      ).toBe(expected);
      expect(codeOf(await confirm(key, token))).toBe(expected);
      expect(codeOf(await call('DELETE', '/tenant/logo', token))).toBe(expected);
    }
    expect((await settings(tenantA)).logoKey).toBeUndefined();
  });

  it('another tenant: its token on this host is 401, a key of tenant A is refused for tenant B', async () => {
    expect(
      (await call('POST', '/tenant/logo-upload', ownerB.token, { contentType: 'image/png' }))
        .status,
    ).toBe(401);
    const foreign = await uploaded(PNG); // a valid logo object of tenant A
    expect(codeOf(await confirm(foreign, ownerB.token, HOST_B))).toBe('400 LOGO_INVALID');
    expect((await settings(tenantB)).logoKey).toBeUndefined();
    expect(await storage.headLogo(tenantA, foreign)).toBeDefined(); // not touched by B's attempt
  });

  it('strict bodies: bad content type or key shape is 400 and nothing is associated', async () => {
    expect(
      codeOf(await call('POST', '/tenant/logo-upload', owner.token, { contentType: 'text/html' })),
    ).toBe('400 BAD_REQUEST');
    expect(
      codeOf(
        await call('POST', '/tenant/logo-upload', owner.token, { contentType: 'image/png', x: 1 }),
      ),
    ).toBe('400 BAD_REQUEST');
    expect(codeOf(await confirm('../x', owner.token))).toBe('400 LOGO_INVALID');
    expect(codeOf(await confirm(`tenants/${tenantA}/branding/../../x`, owner.token))).toBe(
      '400 LOGO_INVALID',
    );
    expect(codeOf(await call('POST', '/tenant/logo', owner.token, { key: 'k', extra: 1 }))).toBe(
      '400 BAD_REQUEST',
    );
    expect((await settings(tenantA)).logoKey).toBeUndefined();
  });
});

live('logo lifecycle', () => {
  it('rejects html declared as png: 400, object removed, nothing associated', async () => {
    const key = await uploaded('<html><script>alert(1)</script></html>');
    expect(codeOf(await confirm(key, owner.token))).toBe('400 LOGO_INVALID');
    expect(await storage.headLogo(tenantA, key)).toBeUndefined();
    expect((await settings(tenantA)).logoKey).toBeUndefined();
  });

  it('rejects an object that was never uploaded (409); the store refuses an empty file', async () => {
    const never = await slot();
    expect(codeOf(await confirm(never.key, owner.token))).toBe('409 LOGO_NOT_UPLOADED');
    expect(await put(await slot(), '')).toBe(400); // the store's policy refuses an empty file
  });

  it('rejects an oversize object written straight to the store (policy bypass): removed, not associated', async () => {
    const { PutObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
    const s = config.storage!;
    const client = new S3Client({
      endpoint: s.endpoint,
      region: s.region,
      forcePathStyle: true,
      credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey() },
    });
    const key = storage.newUploadKey(tenantA);
    await storage.ensureBucket();
    await client.send(
      new PutObjectCommand({
        Bucket: s.bucket,
        Key: key,
        Body: Buffer.concat([PNG, Buffer.alloc(LOGO_MAX_BYTES)]),
      }),
    );
    expect(codeOf(await confirm(key, owner.token))).toBe('400 LOGO_INVALID');
    expect(await storage.headLogo(tenantA, key)).toBeUndefined();
    expect((await settings(tenantA)).logoKey).toBeUndefined();
  });

  it('a valid png round trips: profile has a signed logoUrl (never the key), reads are private and safe', async () => {
    const before = (await audits(tenantA)).length;
    const key = await uploaded(PNG);
    const reply = await confirm(key, owner.token);
    expect(reply.status).toBe(200);
    expect(JSON.stringify(Object.keys(json(reply.text)))).not.toMatch(/key/i); // only the signed URL
    const body = tenantProfileResponseSchema.parse(json(reply.text));
    expect(body.logoUrl).toContain('X-Amz-Signature=');
    const stored = await settings(tenantA);
    expect(stored).toMatchObject({ logoContentType: 'image/png', future: 'x' });
    expect(stored.logoKey).not.toBe(key); // the verified COPY, never the client-writable upload key
    expect(String(stored.logoKey)).not.toContain('/uploads/');
    expect(await storage.headLogo(tenantA, key)).toBeUndefined(); // upload slot consumed

    const read = await fetch(body.logoUrl!);
    expect(read.status).toBe(200);
    expect(read.headers.get('content-type')).toBe('image/png');
    expect(read.headers.get('content-disposition')).toContain('attachment');
    expect(Buffer.from(await read.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await fetch(body.logoUrl!.split('?')[0]!)).status).toBe(403); // unsigned read blocked

    const profile = await call('GET', '/tenant', sale.token); // any staff sees the signed URL
    expect(JSON.stringify(Object.keys(json(profile.text)))).not.toMatch(/key/i);
    expect(tenantProfileResponseSchema.parse(json(profile.text)).logoUrl).toContain(
      'X-Amz-Signature=',
    );
    const rows = await audits(tenantA);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toBe('{"settingKeys": ["logo"]}');
    expect(rows.join()).not.toContain(key);
  });

  it('confirming a consumed upload is 409; replacing the logo removes the old object after commit', async () => {
    const current = (await settings(tenantA)).logoKey as string;
    const before = (await audits(tenantA)).length;
    const consumed = await uploaded(PNG);
    expect((await confirm(consumed, owner.token)).status).toBe(200);
    expect(codeOf(await confirm(consumed, owner.token))).toBe('409 LOGO_NOT_UPLOADED');
    const next = (await settings(tenantA)).logoKey as string;
    expect(next).not.toBe(current);
    expect(await storage.headLogo(tenantA, current)).toBeUndefined();
    expect(await audits(tenantA)).toHaveLength(before + 1);
    expect(await storage.headLogo(tenantA, next)).toBeDefined();
  });

  it('re-POSTing the signed form after confirm cannot change the associated logo', async () => {
    const s = await slot();
    expect(await put(s, JPEG)).toBe(204);
    expect((await confirm(s.key, owner.token)).status).toBe(200);
    const logoKey = (await settings(tenantA)).logoKey as string;
    expect(await put(s, '<html><script>alert(1)</script></html>')).toBe(204); // form still valid
    expect(codeOf(await confirm(s.key, owner.token))).toMatch(/^(400|409) LOGO_/);
    const read = await storage.readLogoPrefix(tenantA, logoKey);
    expect(
      Buffer.from(read ?? [])
        .subarray(0, 3)
        .equals(JPEG.subarray(0, 3)),
    ).toBe(true);
    expect((await settings(tenantA)).logoKey).toBe(logoKey);
    await storage.deleteLogo(tenantA, s.key);
  });

  it('a profile edit keeps the logo; remove clears it, deletes the object and is idempotent', async () => {
    const key = (await settings(tenantA)).logoKey as string;
    expect((await call('PATCH', '/tenant', owner.token, { brandColor: 'blue' })).status).toBe(200);
    expect((await settings(tenantA)).logoKey).toBe(key);

    const before = (await audits(tenantA)).length;
    const gone = await call('DELETE', '/tenant/logo', owner.token);
    expect(json(gone.text).logoUrl).toBeNull();
    const after = await settings(tenantA);
    expect([
      after.logoKey,
      after.logoContentType,
      after.logoIconVersion,
      after.future,
      after.brandColor,
    ]).toEqual([undefined, undefined, undefined, 'x', '#1f68bc']);
    expect(await storage.headLogo(tenantA, key)).toBeUndefined();
    expect((await call('DELETE', '/tenant/logo', owner.token)).status).toBe(200);
    expect(await audits(tenantA)).toHaveLength(before + 1);
  });
});

live('audit atomicity', () => {
  it('a failing audit rolls the association back; the old logo object survives', async () => {
    const failing = new BrandingService(
      storage,
      new TenantService(config, {} as never, {} as never, storage, {} as never),
      { record: () => Promise.reject(new Error('audit down')) } as unknown as AuditWriter,
      new BrandIconService(storage),
    );
    const key = await uploaded(PNG);
    await expect(
      failing.associate({ tenantId: tenantA, userId: owner.userId }, key),
    ).rejects.toThrow('audit down');
    expect((await settings(tenantA)).logoKey).toBeUndefined();
    expect(await storage.headLogo(tenantA, key)).toBeDefined(); // upload kept for a retry
  });
});
