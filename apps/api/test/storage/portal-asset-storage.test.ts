import { expect, it } from 'vitest';
import { PORTAL_ASSET_MAX_BYTES } from '@spamkt/shared';
import { config } from '../support/session-http.js';
import { BrandingKeyError, BrandingStorage } from '../../src/platform/storage/branding-storage.js';

const storage = new BrandingStorage({
  ...config,
  ...(config.storage
    ? { storage: { ...config.storage, publicEndpoint: config.storage.endpoint } }
    : {}),
});
const A = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const B = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const id = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d';

it('rejects foreign, traversal, unsupported extension and upload-as-asset keys before signing', async () => {
  for (const key of [
    `tenants/${B}/portal/${id}.png`,
    `tenants/${A}/portal/../${id}.png`,
    `tenants/${A}/portal/${id}.svg`,
    `tenants/${A}/portal/uploads/${id}`,
    `tenants/${A}/portal/${id}.png\n`,
  ]) {
    expect(() => storage.assertPortalAssetKey(A, key)).toThrow(BrandingKeyError);
    await expect(storage.createPortalReadUrl(A, key)).rejects.toBeInstanceOf(BrandingKeyError);
  }
  expect(() => storage.assertPortalUploadKey(A, `tenants/${B}/portal/uploads/${id}`)).toThrow(
    BrandingKeyError,
  );
  expect(() => storage.assertPortalUploadKey('../x', `tenants/${A}/portal/uploads/${id}`)).toThrow(
    BrandingKeyError,
  );
  expect(() => storage.assertPortalUploadKey(A, `tenants/${A}/portal/uploads/${id}\n`)).toThrow(
    BrandingKeyError,
  );
  expect(() => storage.assertPortalAssetKey(`${A}\n`, `tenants/${A}/portal/${id}.png`)).toThrow(
    BrandingKeyError,
  );
});

it('normalizes tenant ids and signs attachment reads for one hour', async () => {
  const key = `tenants/${A}/portal/${id}.jpg`;
  storage.assertPortalAssetKey(A.toUpperCase(), key);
  const url = new URL(await storage.createPortalReadUrl(A.toUpperCase(), key));
  expect(url.searchParams.get('X-Amz-Expires')).toBe('3600');
  expect(url.searchParams.get('response-content-type')).toBe('image/jpeg');
  expect(url.searchParams.get('response-content-disposition')).toBe('attachment; filename="brand"');
});

it('round trips upload bytes, enforces policy and writes fresh server-only keys', async () => {
  for (const kind of ['logo', 'cover'] as const) {
    const slot = await storage.createPortalUpload(A.toUpperCase(), kind, 'image/png');
    expect(slot.uploadKey).toMatch(new RegExp(`^tenants/${A}/portal/uploads/[0-9a-f-]{36}$`));
    const policy = JSON.parse(Buffer.from(slot.fields.Policy!, 'base64').toString());
    expect(policy.conditions).toContainEqual([
      'content-length-range',
      1,
      PORTAL_ASSET_MAX_BYTES[kind],
    ]);
    expect(await storage.readPortalUpload(A, slot.uploadKey, 10)).toBeUndefined();
    const form = (bytes: Uint8Array) => {
      const body = new FormData();
      for (const [n, v] of Object.entries(slot.fields)) body.append(n, v);
      body.append('file', new Blob([Buffer.from(bytes)]), 'brand.png');
      return body;
    };
    expect(
      (
        await fetch(slot.url, {
          method: 'POST',
          body: form(Buffer.alloc(PORTAL_ASSET_MAX_BYTES[kind] + 1)),
        })
      ).status,
    ).toBe(400);
    expect(
      (await fetch(slot.url, { method: 'POST', body: form(Buffer.from('bytes')) })).status,
    ).toBe(204);
    expect(await storage.readPortalUpload(A, slot.uploadKey, 4)).toBe('too_large');
    expect(
      Buffer.from((await storage.readPortalUpload(A, slot.uploadKey, 10)) as Uint8Array).toString(),
    ).toBe('bytes');
    for (const [type, ext] of [
      ['image/png', 'png'],
      ['image/jpeg', 'jpg'],
      ['image/webp', 'webp'],
    ] as const) {
      const key = await storage.putPortalAsset(A.toUpperCase(), Buffer.from('bytes'), type);
      expect(key).toMatch(new RegExp(`^tenants/${A}/portal/[0-9a-f-]{36}\\.${ext}$`));
      const read = await fetch(await storage.createPortalReadUrl(A, key));
      expect(await read.text()).toBe('bytes');
      expect(read.headers.get('content-type')).toBe(type);
      await storage.deletePortalObject(A, key);
      expect((await fetch(await storage.createPortalReadUrl(A, key))).status).toBe(404);
    }
    await storage.deletePortalObject(A, slot.uploadKey);
    expect(await storage.readPortalUpload(A, slot.uploadKey, 10)).toBeUndefined();
  }
});
