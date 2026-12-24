// S28-02b: PortalImageFlow against a fake storage (host test, no DB, no S3).
import { PORTAL_IMAGE_MAX_BYTES } from '@spamkt/shared';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import {
  BrandingKeyError,
  type BrandingStorage,
} from '../../src/platform/storage/branding-storage.js';
import { PortalImageFlow } from '../../src/modules/portal/portal-image-flow.js';

const T = '0198f0a0-0000-7000-8000-000000000001';
const SLOT = `tenants/${T}/portal/uploads/0198f0a0-0000-7000-8000-0000000000aa`;
const CODES = { invalid: 'X_INVALID', notUploaded: 'X_NOT_UPLOADED' };
const png = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: '#b6457f' } })
    .png()
    .toBuffer();

function setup(
  over: {
    upload?: Uint8Array | 'too_large' | undefined;
    key?: (t: string, k: string) => void;
    available?: boolean;
    url?: () => Promise<string>;
    del?: () => Promise<void>;
  } = {},
) {
  const storage = {
    available: over.available ?? true,
    assertPortalUploadKey: vi.fn(
      over.key ??
        ((t: string, k: string) => {
          if (!k.startsWith(`tenants/${t}/portal/uploads/`)) throw new BrandingKeyError();
        }),
    ),
    readPortalUpload: vi.fn(async () => over.upload),
    putPortalAsset: vi.fn(async () => `tenants/${T}/portal/new.png`),
    createPortalUpload: vi.fn(async () => ({ uploadKey: SLOT })),
    createPortalReadUrl: vi.fn(over.url ?? (async () => 'https://s3.test/signed')),
    deletePortalObject: vi.fn(over.del ?? (async () => undefined)),
  };
  return { storage, flow: new PortalImageFlow(storage as unknown as BrandingStorage) };
}
const status = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(AppException);
  return (e as AppException).getStatus();
};

describe('PortalImageFlow.readChecked', () => {
  it('rejects a foreign-tenant or non-upload key with 400 before any storage read', async () => {
    const { flow, storage } = setup();
    for (const key of [`tenants/other/portal/uploads/x`, 'anything', `tenants/${T}/portal/a.png`])
      expect(await status(flow.readChecked(T, 'product', key, CODES))).toBe(400);
    expect(storage.readPortalUpload).not.toHaveBeenCalled();
  });

  it('answers 409 when the slot is empty', async () => {
    const { flow } = setup({ upload: undefined });
    expect(await status(flow.readChecked(T, 'service', SLOT, CODES))).toBe(409);
  });

  it.each([
    ['corrupt bytes', async () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])],
    ['599 x 400', () => png(599, 400)],
    ['too large', async () => 'too_large' as const],
  ])('answers 422 and deletes the slot for %s', async (_n, make) => {
    const { flow, storage } = setup({ upload: await make() });
    expect(await status(flow.readChecked(T, 'product', SLOT, CODES))).toBe(422);
    expect(storage.deletePortalObject).toHaveBeenCalledWith(T, SLOT);
  });

  it('reads with the byte cap of the kind and returns a valid 600 x 400 image', async () => {
    const { flow, storage } = setup({ upload: await png(600, 400) });
    const checked = await flow.readChecked(T, 'service', SLOT, CODES);
    expect(checked.type).toBe('image/png');
    expect(checked.bytes.byteLength).toBeGreaterThan(0);
    expect(storage.readPortalUpload).toHaveBeenCalledWith(T, SLOT, PORTAL_IMAGE_MAX_BYTES.service);
    expect(storage.deletePortalObject).not.toHaveBeenCalled();
  });
});

describe('PortalImageFlow.discard and readUrl', () => {
  it('discard swallows a storage failure', async () => {
    const { flow } = setup({
      del: async () => {
        throw new Error('s3 down');
      },
    });
    await expect(flow.discard(T, SLOT)).resolves.toBeUndefined();
  });

  it('readUrl is null for a null key, without storage, or when signing throws', async () => {
    const key = `tenants/${T}/portal/a.png`;
    const ok = setup();
    expect(await ok.flow.readUrl(T, null)).toBeNull();
    expect(ok.storage.createPortalReadUrl).not.toHaveBeenCalled();
    expect(await ok.flow.readUrl(T, key)).toBe('https://s3.test/signed');
    expect(await setup({ available: false }).flow.readUrl(T, key)).toBeNull();
    const broken = setup({
      url: async () => {
        throw new Error('sign');
      },
    });
    expect(await broken.flow.readUrl(T, key)).toBeNull();
  });
});
