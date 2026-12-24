import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { MediaStorageError } from '../../src/platform/storage/media-storage.js';
import { mediaStorageFixture } from '../support/media-storage.js';

const { storage, client, bucket } = mediaStorageFixture();
const tenant = uuidv7();
const message = uuidv7();
const attachment = uuidv7();
afterAll(() => client.destroy());
describe('media storage', () => {
  it.each(['2026-12-31T23:30:00+07:00', '2026-12-31T17:30:00Z', '2027-01-01T00:30:00+07:00'])(
    'uses the UTC month for %s',
    (time) => {
      expect(
        storage.mediaKey(
          tenant.toUpperCase(),
          time,
          message.toUpperCase(),
          attachment.toUpperCase(),
        ),
      ).toBe(`tenants/${tenant}/media/2026/12/${message}/${attachment}`);
      const thumb = storage.mediaKey(tenant, time, message, attachment, 'thumb.webp');
      expect(thumb).toBe(`tenants/${tenant}/media/2026/12/${message}/${attachment}.thumb.webp`);
      expect(() => storage.assertMediaKey(tenant, thumb)).not.toThrow();
    },
  );
  it('rejects malformed dates and ids', () => {
    for (const [time, id] of [
      ['invalid', message],
      ['2026-12-31', 'invalid'],
    ])
      expect(() => storage.mediaKey(tenant, time!, id!, attachment)).toThrow(MediaStorageError);
  });
  it('rejects foreign tenants, traversal, invalid ids and branding keys', () => {
    const key = storage.mediaKey(tenant, '2026-12-31', message, attachment);
    for (const bad of [
      key.replace(tenant, uuidv7()),
      `${key}/..`,
      key.replace(attachment, 'invalid'),
      `tenants/${tenant}/branding/${attachment}`,
      `${key}\n`,
    ])
      expect(() => storage.assertMediaKey(tenant, bad)).toThrow(MediaStorageError);
  });
  it('writes, reads and deletes the exact size and content type', async () => {
    const key = storage.mediaKey(tenant, '2026-12-31', message, attachment);
    try {
      const bytes = Uint8Array.of(0xff, 0xd8, 0xff);
      await storage.putObject(tenant, key, bytes, 'image/jpeg');
      const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      expect(head.ContentLength).toBe(3);
      expect(head.ContentType).toBe('image/jpeg');
      await expect(storage.getObject(tenant, key)).resolves.toEqual(bytes);
      await storage.deleteObject(tenant, key);
      await expect(storage.getObject(tenant, key)).rejects.toMatchObject({
        code: 'storage_failed',
      });
    } finally {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    }
  });
  it('writes, signs and deletes an avatar object; foreign tenants are rejected', async () => {
    const account = uuidv7();
    const key = storage.avatarKey(tenant, account, 'user', 'zalo_1', 'a'.repeat(32));
    try {
      await storage.putObject(tenant, key, Uint8Array.of(0x52, 0x49), 'image/webp');
      const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      expect(head.ContentType).toBe('image/webp');
      expect(await storage.createReadUrl(tenant, key, 'image/webp')).toContain('X-Amz-Expires=300');
      await expect(storage.deleteObject(uuidv7(), key)).rejects.toMatchObject({
        code: 'invalid_key',
      });
      await storage.deleteObject(tenant, key);
      await expect(
        client.send(new HeadObjectCommand({ Bucket: bucket, Key: key })),
      ).rejects.toBeDefined();
    } finally {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    }
  });
});
