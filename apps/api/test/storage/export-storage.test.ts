import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { ExportStorage, ExportStorageError } from '../../src/platform/storage/export-storage.js';

const apiConfig = loadApiConfig({ ...process.env, NODE_ENV: 'test' }, { scrubSecrets: false });
const storageConfig = apiConfig.storage;
if (!storageConfig || storageConfig.bucket !== 'spamkt-test')
  throw new Error('export storage tests require tools storage bucket spamkt-test');
const storage = new ExportStorage(apiConfig);
const client = new S3Client({
  endpoint: storageConfig.endpoint,
  region: storageConfig.region,
  forcePathStyle: true,
  credentials: {
    accessKeyId: storageConfig.accessKeyId,
    secretAccessKey: storageConfig.secretAccessKey(),
  },
});
const tenantId = uuidv7();
const foreignTenantId = uuidv7();
const exportId = uuidv7();

afterAll(() => {
  client.destroy();
  storage.onModuleDestroy();
});

describe('customer export storage', () => {
  it('normalizes export keys and rejects foreign, malformed, and traversal keys', () => {
    const key = storage.exportKey(tenantId.toUpperCase(), exportId.toUpperCase());
    expect(key).toBe(`tenants/${tenantId}/exports/${exportId}.xlsx`);
    expect(() => storage.assertExportKey(tenantId, key)).not.toThrow();
    for (const invalid of [
      key.replace(tenantId, foreignTenantId),
      key.replace('/exports/', '/branding/'),
      key.replace(exportId, 'invalid'),
      `${key}/../private`,
      `${key}\n`,
    ])
      expect(() => storage.assertExportKey(tenantId, invalid)).toThrow(ExportStorageError);
    expect(() => storage.exportKey('invalid', exportId)).toThrow(ExportStorageError);
  });

  it('stores bytes and readable streams as no-store XLSX objects', async () => {
    const bytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4);
    const readableBytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 5, 6, 7, 8);
    const byteKey = storage.exportKey(tenantId, exportId);
    const streamKey = storage.exportKey(tenantId, uuidv7());
    try {
      await storage.putObject(tenantId, byteKey, bytes);
      await storage.putObject(
        tenantId,
        streamKey,
        Readable.from([readableBytes.subarray(0, 3), readableBytes.subarray(3)]),
      );
      for (const [key, expected] of [
        [byteKey, bytes],
        [streamKey, readableBytes],
      ] as const) {
        const head = await client.send(
          new HeadObjectCommand({ Bucket: storageConfig.bucket, Key: key }),
        );
        expect(head.ContentLength).toBe(expected.byteLength);
        expect(head.ContentType).toBe(
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
        expect(head.CacheControl).toBe('private, no-store, max-age=0');
        const response = await client.send(
          new GetObjectCommand({ Bucket: storageConfig.bucket, Key: key }),
        );
        expect(Array.from((await response.Body?.transformToByteArray()) ?? [])).toEqual(
          Array.from(expected),
        );
      }
    } finally {
      await storage.deleteObject(tenantId, byteKey);
      await storage.deleteObject(tenantId, streamKey);
    }
  });

  it('deletes an absent export object idempotently', async () => {
    const key = storage.exportKey(tenantId, uuidv7());
    await storage.deleteObject(tenantId, key);
    await storage.deleteObject(tenantId, key);
  });

  it('signs attachment URLs with forced XLSX and no-store response headers', async () => {
    const key = storage.exportKey(tenantId, exportId);
    const signed = new URL(await storage.createReadUrl(tenantId, key, 301));
    expect(signed.origin).toBe(storageConfig.publicEndpoint);
    expect(signed.searchParams.get('response-content-disposition')).toBe(
      'attachment; filename="customer-export.xlsx"',
    );
    expect(signed.searchParams.get('response-content-type')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(signed.searchParams.get('response-cache-control')).toBe('private, no-store, max-age=0');
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('300');
  });

  it('serves a real signed MinIO GET through the internal test endpoint', async () => {
    const bytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 9, 8, 7, 6);
    const key = storage.exportKey(tenantId, uuidv7());
    const internalStorage =
      storageConfig.publicEndpoint === storageConfig.endpoint
        ? storage
        : new ExportStorage({
            ...apiConfig,
            storage: { ...storageConfig, publicEndpoint: storageConfig.endpoint },
          });
    try {
      await storage.putObject(tenantId, key, bytes);
      const url = await internalStorage.createReadUrl(tenantId, key, 300);
      let response: Response;
      try {
        response = await fetch(url);
      } catch {
        throw new Error('signed MinIO GET failed');
      }
      expect(response.ok).toBe(true);
      expect(response.headers.get('content-type')).toContain(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="customer-export.xlsx"',
      );
      expect(response.headers.get('cache-control')).toBe('private, no-store, max-age=0');
      expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(Array.from(bytes));
    } finally {
      await storage.deleteObject(tenantId, key);
      if (internalStorage !== storage) internalStorage.onModuleDestroy();
    }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5])(
    'rejects invalid URL expiry %s',
    async (expiry) => {
      await expect(
        storage.createReadUrl(tenantId, storage.exportKey(tenantId, exportId), expiry),
      ).rejects.toBeInstanceOf(ExportStorageError);
    },
  );

  it('reports unavailable storage with a fixed 503 and no secret details', async () => {
    const unavailable = new ExportStorage({ ...apiConfig, storage: undefined });
    expect(unavailable.available).toBe(false);
    await expect(
      unavailable.putObject(tenantId, storage.exportKey(tenantId, exportId), Uint8Array.of(1)),
    ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE', status: 503 });
    unavailable.onModuleDestroy();
  });
});
