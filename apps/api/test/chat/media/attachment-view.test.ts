import { DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  attachmentView,
  type StoredAttachmentRow,
} from '../../../src/modules/chat/media/attachment-view.js';
import { loadApiConfig } from '../../../src/platform/config/config.module.js';
import { MediaStorageError } from '../../../src/platform/storage/media-storage.js';
import { mediaStorageFixture } from '../../support/media-storage.js';

const { storage, client, bucket } = mediaStorageFixture();
const tenantId = uuidv7();
const key = storage.mediaKey(tenantId, '2026-11-05', uuidv7(), uuidv7());
const row: StoredAttachmentRow = {
  id: uuidv7(),
  kind: 'photo',
  status: 'stored',
  errorCode: null,
  storageKey: key,
  thumbnailKey: `${key}.thumb.webp`,
  mimeType: 'image/png',
  sizeBytes: 3,
  width: 100,
  height: 50,
};
afterAll(async () => {
  try {
    const found = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: `tenants/${tenantId}/` }),
    );
    if (found.Contents?.length)
      await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: found.Contents.map((object) => ({ Key: object.Key! })) },
        }),
      );
  } finally {
    client.destroy();
  }
});

describe('attachment view', () => {
  it.each([
    ['image/png', 'inline'],
    ['video/mp4', 'inline'],
    ['audio/aac', 'inline'],
    ['application/pdf', 'attachment'],
  ])('signs %s with forced type and %s disposition', async (mimeType, disposition) => {
    await storage.putObject(tenantId, key, Uint8Array.of(1, 2, 3), mimeType);
    await storage.putObject(tenantId, `${key}.thumb.webp`, Uint8Array.of(1), 'image/webp');
    const view = await attachmentView(storage, tenantId, { ...row, mimeType });
    const config = loadApiConfig(undefined, { scrubSecrets: false });
    const publicEndpoint = config.storage!.publicEndpoint;
    const url = new URL(view.url!);
    expect(url.origin).toBe(new URL(publicEndpoint).origin);
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeGreaterThan(0);
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(300);
    expect(url.searchParams.get('response-content-type')).toBe(mimeType);
    expect(url.searchParams.get('response-content-disposition')).toBe(disposition);
    const thumb = new URL(view.thumbnailUrl!);
    expect(thumb.origin).toBe(url.origin);
    expect(thumb.searchParams.get('response-content-type')).toBe('image/webp');
    expect(thumb.searchParams.get('response-content-disposition')).toBe('inline');
    for (const forbidden of ['zdn.vn', 'dlmd.me', 'source'])
      expect(JSON.stringify(view)).not.toContain(forbidden);
  });
  it.each(['pending', 'failed'])('does not sign URLs for %s', async (status) => {
    const createReadUrl = vi.fn<typeof storage.createReadUrl>();
    const view = await attachmentView({ createReadUrl }, tenantId, { ...row, status });
    expect(view).toMatchObject({ url: null, thumbnailUrl: null });
    expect(createReadUrl).not.toHaveBeenCalled();
  });
  it('keeps an absent thumbnail null', async () => {
    const view = await attachmentView(storage, tenantId, { ...row, thumbnailKey: null });
    expect(view).toMatchObject({ thumbnailUrl: null });
  });
  it('rejects another tenant’s original or thumbnail key', async () => {
    const foreign = storage.mediaKey(uuidv7(), '2026-11-05', uuidv7(), uuidv7());
    for (const invalid of [
      { ...row, storageKey: foreign },
      { ...row, thumbnailKey: `${foreign}.thumb.webp` },
    ])
      await expect(attachmentView(storage, tenantId, invalid)).rejects.toBeInstanceOf(
        MediaStorageError,
      );
  });
});
