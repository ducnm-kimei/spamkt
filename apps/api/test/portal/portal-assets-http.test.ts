import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import {
  portalAssetUploadSchema,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import sharp from 'sharp';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { BrandingStorage } from '../../src/platform/storage/branding-storage.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { PortalModule } from '../../src/modules/portal/portal.module.js';
import { config } from '../support/session-http.js';
import type { Reply } from '../support/http.js';
import { portalWorld, type PortalActor } from './portal.fixture.js';

let f: Awaited<ReturnType<typeof portalWorld>>;
let storage: BrandingStorage;
let client: S3Client;
const portalStorage = () => f.app.select(PortalModule).get(BrandingStorage, { strict: true });
const s = config.storage!;
beforeAll(async () => {
  f = await portalWorld();
  storage = new BrandingStorage({ ...config, storage: { ...s, publicEndpoint: s.endpoint } });
  // Sign against the Compose endpoint reachable by the test browser, using the real S3 boundary.
  vi.spyOn(portalStorage(), 'createPortalUpload').mockImplementation(
    storage.createPortalUpload.bind(storage),
  );
  client = new S3Client({
    endpoint: s.endpoint,
    region: s.region,
    forcePathStyle: true,
    credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey() },
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  client?.destroy();
  await f?.close();
});
const view = (r: Reply) => {
  expect(r.status, r.text).toBe(200);
  expect(r.headers['cache-control']).toBe('no-store');
  return portalSettingsViewSchema.parse(JSON.parse(r.text));
};
const problem = (r: Reply, status: number, code: string) => {
  expect(r.status, r.text).toBe(status);
  expect(JSON.parse(r.text)).toMatchObject({ code });
};
const image = (width = 512, height = 512) =>
  sharp({ create: { width, height, channels: 3, background: '#b6457f' } });
const slot = async (kind: 'logo' | 'cover' = 'logo', actor: PortalActor = 'owner') => {
  const r = await f.call(actor, 'POST', '/portal-settings/asset-uploads', {
    kind,
    contentType: 'image/png',
  });
  expect(r.status, r.text).toBe(200);
  return portalAssetUploadSchema.parse(JSON.parse(r.text));
};
const put = async (upload: Awaited<ReturnType<typeof slot>>, bytes: Uint8Array) => {
  const form = new FormData();
  for (const [n, v] of Object.entries(upload.fields)) form.append(n, v);
  form.append('file', new Blob([Buffer.from(bytes)]), 'brand.png');
  return (await fetch(upload.url, { method: 'POST', body: form })).status;
};
const uploaded = async (
  bytes: Uint8Array,
  kind: 'logo' | 'cover' = 'logo',
  actor: PortalActor = 'owner',
) => {
  const upload = await slot(kind, actor);
  expect(await put(upload, bytes)).toBe(204);
  return upload.uploadKey;
};
const version = async () => view(await f.call('owner', 'GET')).settings.version;
const associate = (uploadKey: string, v: number, kind = 'logo', actor: PortalActor = 'owner') =>
  f.call(actor, 'POST', '/portal-settings/assets', { kind, uploadKey, version: v });
const objects = async () =>
  (
    await client.send(
      new ListObjectsV2Command({ Bucket: s.bucket, Prefix: `tenants/${f.ta}/portal/` }),
    )
  ).Contents?.map((o) => o.Key!)
    .filter((k) => !k.includes('/uploads/'))
    .sort() ?? [];
const row = async () => (await f.snapshot()).settings[0]!;

it('requires all scope and the portal plan for all asset routes', async () => {
  for (const actor of ['mgrA', 'sale', 'ownerC'] as const) {
    for (const [path, body] of [
      ['/asset-uploads', { kind: 'logo', contentType: 'image/png' }],
      ['/assets', { kind: 'logo', uploadKey: 'x', version: 1 }],
      ['/assets/remove', { kind: 'cover', version: 1 }],
    ] as const)
      problem(
        await f.call(actor, 'POST', `/portal-settings${path}`, body),
        403,
        actor === 'ownerC' ? 'PORTAL_DISABLED' : 'PERMISSION_DENIED',
      );
  }
});

it('cleans a new asset when settings are not saved and rejects absent uploads', async () => {
  const uploadKey = await uploaded(await image().png().toBuffer());
  problem(await associate(uploadKey, 1), 409, 'PORTAL_SETTINGS_NOT_SAVED');
  expect(await objects()).toEqual([]);
  const empty = await slot();
  problem(await associate(empty.uploadKey, 1), 409, 'PORTAL_ASSET_NOT_UPLOADED');
  const defaults = view(await f.call('owner', 'GET')).settings;
  view(
    await f.call('owner', 'PUT', '/portal-settings', {
      ...portalSettingsBodySchema.strip().parse(defaults),
      displayName: 'Saved portal',
    }),
  );
});

it('associates a logo, returns a signed URL and audits only the field code', async () => {
  const uploadKey = await uploaded(await image().png().toBuffer());
  const result = view(await associate(uploadKey, await version()));
  expect(result.settings.logoUrl).toContain('X-Amz-Signature=');
  expect(new URL(result.settings.logoUrl!).searchParams.get('X-Amz-Expires')).toBe('3600');
  const key = (await row()).logo_key as string;
  expect(key).toMatch(new RegExp(`^tenants/${f.ta}/portal/[0-9a-f-]{36}\\.png$`));
  expect(await storage.readPortalUpload(f.ta, uploadKey, 2 ** 21)).toBeUndefined();
  const audit = (await f.snapshot()).audit.at(-1);
  expect(audit).toEqual({ after: { target: 'tenant', targetId: f.ta, fields: ['logo'] } });
  expect(JSON.stringify(audit)).not.toContain(key);
  expect(JSON.stringify(audit)).not.toContain('http');
  expect(view(await f.call('mgrA', 'GET')).settings.logoUrl).toBeTruthy();
});

it('uses bytes instead of declared type and deletes the replaced object after commit', async () => {
  const previous = (await row()).logo_key as string;
  const uploadKey = await uploaded(await image(1024, 1024).jpeg().toBuffer());
  view(await associate(uploadKey, await version()));
  expect((await row()).logo_key).toMatch(/\.jpg$/);
  expect((await fetch(await storage.createPortalReadUrl(f.ta, previous))).status).toBe(404);
});

it('rejects text, small and non-square logos without creating assets and deletes uploads', async () => {
  for (const bytes of [
    Buffer.from('text'),
    await image(300, 300).png().toBuffer(),
    await image(600, 512).png().toBuffer(),
  ]) {
    const before = await objects();
    const uploadKey = await uploaded(bytes);
    problem(await associate(uploadKey, await version()), 422, 'PORTAL_ASSET_INVALID');
    expect(await objects()).toEqual(before);
    expect(await storage.readPortalUpload(f.ta, uploadKey, 2 ** 21)).toBeUndefined();
  }
  expect(await put(await slot(), Buffer.alloc(2 ** 21 + 1))).toBe(400);
});

it('rejects foreign keys without touching the foreign object', async () => {
  const key = await uploaded(await image().png().toBuffer(), 'logo', 'ownerB');
  problem(await associate(key, await version()), 400, 'PORTAL_ASSET_INVALID');
  expect(await storage.readPortalUpload(f.tb, key, 2 ** 21)).toBeInstanceOf(Uint8Array);
  expect(view(await f.call('ownerB', 'GET')).settings.logoUrl).toBeNull();
  await storage.deletePortalObject(f.tb, key);
});

it('rolls back stale versions and audit failures, deleting only the new asset', async () => {
  const before = await f.snapshot();
  const keys = await objects();
  problem(
    await associate(await uploaded(await image().png().toBuffer()), (await version()) + 1),
    409,
    'VERSION_CONFLICT',
  );
  expect(await objects()).toEqual(keys);
  expect(await f.snapshot()).toEqual(before);
  const audit = vi
    .spyOn(f.app.get(AuditWriter), 'record')
    .mockRejectedValueOnce(new Error('audit failed'));
  try {
    expect(
      (await associate(await uploaded(await image().png().toBuffer()), await version())).status,
    ).toBe(500);
  } finally {
    audit.mockRestore();
  }
  expect(await objects()).toEqual(keys);
  expect(await f.snapshot()).toEqual(before);
});

it('allows an all-scope holder to add and remove the cover with an atomic audit', async () => {
  await f.setPermissions('sale', [{ permission: 'portal.settings', scope: 'all' }]);
  const upload = await uploaded(await image(1600, 600).webp().toBuffer(), 'cover', 'sale');
  view(await associate(upload, await version(), 'cover', 'sale'));
  const previous = (await row()).cover_key as string;
  expect(previous).toMatch(/\.webp$/);
  const result = view(
    await f.call('sale', 'POST', '/portal-settings/assets/remove', {
      kind: 'cover',
      version: await version(),
    }),
  );
  expect(result.settings.coverUrl).toBeNull();
  expect((await row()).cover_key).toBeNull();
  expect((await f.snapshot()).audit.at(-1)).toEqual({
    after: { target: 'tenant', targetId: f.ta, fields: ['cover'] },
  });
  expect((await fetch(await storage.createPortalReadUrl(f.ta, previous))).status).toBe(404);
});

it('keeps GET available when signing fails', async () => {
  const signing = vi
    .spyOn(portalStorage(), 'createPortalReadUrl')
    .mockRejectedValueOnce(new Error('unavailable'));
  try {
    expect(view(await f.call('owner', 'GET')).settings.logoUrl).toBeNull();
  } finally {
    signing.mockRestore();
  }
});
