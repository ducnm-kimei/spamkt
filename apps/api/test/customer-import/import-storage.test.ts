// S7-14b: import files live only under tenants/<tenant>/imports/<id>.xlsx and reads are bounded.
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import {
  IMPORT_MAX_BYTES,
  ImportStorage,
  ImportStorageError,
} from '../../src/platform/storage/import-storage.js';

const apiConfig = loadApiConfig({ ...process.env, NODE_ENV: 'test' }, { scrubSecrets: false });
const storageConfig = apiConfig.storage;
if (!storageConfig || storageConfig.bucket !== 'spamkt-test')
  throw new Error('import storage tests require tools storage bucket spamkt-test');
const storage = new ImportStorage(apiConfig);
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

afterAll(() => {
  client.destroy();
  storage.onModuleDestroy();
});

describe('customer import storage (S7-14b)', () => {
  it('normalizes import keys and rejects foreign, malformed and traversal keys', () => {
    const importId = uuidv7();
    const key = storage.importKey(tenantId.toUpperCase(), importId.toUpperCase());
    expect(key).toBe(`tenants/${tenantId}/imports/${importId}.xlsx`);
    expect(() => storage.assertImportKey(tenantId, key)).not.toThrow();
    for (const invalid of [
      key.replace(tenantId, foreignTenantId),
      key.replace('/imports/', '/exports/'),
      key.replace(importId, 'invalid'),
      `${key}/../private`,
      `${key}\n`,
    ])
      expect(() => storage.assertImportKey(tenantId, invalid)).toThrow(ImportStorageError);
    expect(() => storage.importKey('invalid', importId)).toThrow(ImportStorageError);
  });

  it('S13-08c: builds package import keys and keeps the two folders apart', async () => {
    const importId = uuidv7();
    const key = storage.packageImportKey(tenantId.toUpperCase(), importId.toUpperCase());
    expect(key).toBe(`tenants/${tenantId}/package-imports/${importId}.xlsx`);
    expect(() => storage.assertPackageImportKey(tenantId, key)).not.toThrow();
    for (const invalid of [
      key.replace(tenantId, foreignTenantId),
      key.replace('/package-imports/', '/imports/'),
      key.replace('/package-imports/', '/exports/'),
      key.replace(importId, 'invalid'),
      `${key}/../private`,
      `${key}\n`,
    ])
      expect(() => storage.assertPackageImportKey(tenantId, invalid)).toThrow(ImportStorageError);
    // Each assert accepts only its own folder.
    expect(() => storage.assertImportKey(tenantId, key)).toThrow(ImportStorageError);
    expect(() =>
      storage.assertPackageImportKey(tenantId, storage.importKey(tenantId, importId)),
    ).toThrow(ImportStorageError);
    expect(() => storage.packageImportKey('invalid', importId)).toThrow(ImportStorageError);
    // put/get/delete take either folder but never another tenant's or a free-form key.
    const foreign = storage.packageImportKey(foreignTenantId, uuidv7());
    await expect(storage.putObject(tenantId, foreign, Uint8Array.of(1))).rejects.toBeInstanceOf(
      ImportStorageError,
    );
    await expect(storage.getObject(tenantId, foreign)).rejects.toBeInstanceOf(ImportStorageError);
    await expect(storage.deleteObject(tenantId, foreign)).rejects.toBeInstanceOf(
      ImportStorageError,
    );
    await expect(
      storage.getObject(tenantId, `tenants/${tenantId}/portal/${importId}.xlsx`),
    ).rejects.toBeInstanceOf(ImportStorageError);
  });

  it('S13-08c: round-trips and deletes a package import object', async () => {
    const bytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 1, 2, 3);
    const key = storage.packageImportKey(tenantId, uuidv7());
    try {
      await storage.putObject(tenantId, key, bytes);
      expect(await storage.getObject(tenantId, key)).toEqual(new Uint8Array(bytes));
    } finally {
      await storage.deleteObject(tenantId, key);
    }
    expect(await storage.getObject(tenantId, key)).toBeUndefined();
  });

  it('S25-04b: builds product import keys and keeps the three folders apart', async () => {
    const importId = uuidv7();
    const key = storage.productImportKey(tenantId.toUpperCase(), importId.toUpperCase());
    expect(key).toBe(`tenants/${tenantId}/product-imports/${importId}.xlsx`);
    expect(() => storage.assertProductImportKey(tenantId, key)).not.toThrow();
    for (const invalid of [
      key.replace(tenantId, foreignTenantId),
      key.replace('/product-imports/', '/imports/'),
      key.replace('/product-imports/', '/package-imports/'),
      key.replace('/product-imports/', '/exports/'),
      key.replace(importId, 'invalid'),
      key.replace('.xlsx', '.csv'),
      `${key}/../private`,
      `${key}\n`,
    ])
      expect(() => storage.assertProductImportKey(tenantId, invalid)).toThrow(ImportStorageError);
    // Each assert accepts only its own folder.
    expect(() => storage.assertImportKey(tenantId, key)).toThrow(ImportStorageError);
    expect(() => storage.assertPackageImportKey(tenantId, key)).toThrow(ImportStorageError);
    expect(() =>
      storage.assertProductImportKey(tenantId, storage.importKey(tenantId, importId)),
    ).toThrow(ImportStorageError);
    expect(() =>
      storage.assertProductImportKey(tenantId, storage.packageImportKey(tenantId, importId)),
    ).toThrow(ImportStorageError);
    expect(() => storage.productImportKey('invalid', importId)).toThrow(ImportStorageError);
    // put/get/delete take a product key of the same tenant but never another tenant's.
    const foreign = storage.productImportKey(foreignTenantId, uuidv7());
    await expect(storage.putObject(tenantId, foreign, Uint8Array.of(1))).rejects.toBeInstanceOf(
      ImportStorageError,
    );
    await expect(storage.getObject(tenantId, foreign)).rejects.toBeInstanceOf(ImportStorageError);
    await expect(storage.deleteObject(tenantId, foreign)).rejects.toBeInstanceOf(
      ImportStorageError,
    );
  });

  it('S25-04b: round-trips and deletes a product import object', async () => {
    const bytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 4, 5, 6);
    const key = storage.productImportKey(tenantId, uuidv7());
    try {
      await storage.putObject(tenantId, key, bytes);
      expect(await storage.getObject(tenantId, key)).toEqual(new Uint8Array(bytes));
    } finally {
      await storage.deleteObject(tenantId, key);
    }
    expect(await storage.getObject(tenantId, key)).toBeUndefined();
  });

  it('refuses another tenant key on every operation', async () => {
    const foreignKey = storage.importKey(foreignTenantId, uuidv7());
    await expect(storage.putObject(tenantId, foreignKey, Uint8Array.of(1))).rejects.toBeInstanceOf(
      ImportStorageError,
    );
    await expect(storage.getObject(tenantId, foreignKey)).rejects.toBeInstanceOf(
      ImportStorageError,
    );
    await expect(storage.deleteObject(tenantId, foreignKey)).rejects.toBeInstanceOf(
      ImportStorageError,
    );
  });

  it('round-trips bytes as a no-store XLSX object and deletes it', async () => {
    const bytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 9, 8, 7, 6);
    const key = storage.importKey(tenantId, uuidv7());
    try {
      await storage.putObject(tenantId, key, bytes);
      expect(await storage.getObject(tenantId, key)).toEqual(new Uint8Array(bytes));
      const head = await client.send(
        new HeadObjectCommand({ Bucket: storageConfig.bucket, Key: key }),
      );
      expect(head.ContentType).toBe(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      expect(head.CacheControl).toBe('private, no-store, max-age=0');
    } finally {
      await storage.deleteObject(tenantId, key);
    }
    expect(await storage.getObject(tenantId, key)).toBeUndefined();
  });

  it('answers undefined for a missing object and accepts deleting it', async () => {
    const key = storage.importKey(tenantId, uuidv7());
    expect(await storage.getObject(tenantId, key)).toBeUndefined();
    await expect(storage.deleteObject(tenantId, key)).resolves.toBeUndefined();
  });

  it('refuses bodies over 5 MiB', async () => {
    expect(IMPORT_MAX_BYTES).toBe(5 * 1024 * 1024);
    const key = storage.importKey(tenantId, uuidv7());
    await expect(
      storage.putObject(tenantId, key, new Uint8Array(IMPORT_MAX_BYTES + 1)),
    ).rejects.toMatchObject({ name: 'ImportStorageError', code: 'body_too_large' });
    expect(await storage.getObject(tenantId, key)).toBeUndefined();
  });

  it('maps a network error while reading the body to the retryable 503', async () => {
    const stubbed = new ImportStorage(apiConfig);
    const failing = new Readable({
      read() {
        this.destroy(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
      },
    });
    const send = (command: unknown) =>
      Promise.resolve(
        command instanceof HeadObjectCommand
          ? { ContentLength: 3 }
          : command instanceof GetObjectCommand
            ? { Body: failing }
            : {},
      );
    (stubbed as unknown as { internal: { send: typeof send; destroy(): void } }).internal = {
      send,
      destroy: () => undefined,
    };
    await expect(
      stubbed.getObject(tenantId, stubbed.importKey(tenantId, uuidv7())),
    ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
  });
});
