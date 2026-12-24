import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Readable } from 'node:stream';
import { API_CONFIG, type ApiConfig, type ApiStorageConfig } from '../config/config.module.js';
import { AppException } from '../errors/problem.filter.js';

// S7-14b: uploaded customer import workbooks. Same shape as ExportStorage, without a signed URL:
// only the API reads the file back, under tenants/<tenant>/imports/<import>.xlsx.
const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const NO_STORE = 'private, no-store, max-age=0';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
/** The largest import file accepted on upload and read back. */
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;

export class ImportStorageError extends Error {
  override readonly name = 'ImportStorageError';

  constructor(readonly code: 'invalid_key' | 'body_too_large' | 'body_failed') {
    super(
      {
        invalid_key: 'invalid customer import object key',
        body_too_large: 'customer import object too large',
        body_failed: 'customer import body failed',
      }[code],
    );
  }
}

const id = (value: string): string => {
  const lower = value.toLowerCase();
  if (lower.length !== 36 || !new RegExp(`^${UUID}$`, 'u').test(lower))
    throw new ImportStorageError('invalid_key');
  return lower;
};

const statusOf = (error: unknown): number | undefined =>
  (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
const nameOf = (error: unknown): string | undefined => (error as { name?: string } | null)?.name;
const notFound = (error: unknown) =>
  statusOf(error) === 404 || nameOf(error) === 'NotFound' || nameOf(error) === 'NoSuchKey';
const unavailable = () => new AppException(503, 'STORAGE_UNAVAILABLE', undefined, { quiet: true });

async function collectBody(body: Readable | Uint8Array): Promise<Uint8Array> {
  if (body instanceof Uint8Array) {
    if (body.byteLength > IMPORT_MAX_BYTES) throw new ImportStorageError('body_too_large');
    return body;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of body) {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (!(bytes instanceof Uint8Array)) throw new ImportStorageError('body_failed');
      total += bytes.byteLength;
      if (total > IMPORT_MAX_BYTES) {
        body.destroy();
        throw new ImportStorageError('body_too_large');
      }
      chunks.push(Buffer.from(bytes));
    }
  } catch (error) {
    body.destroy();
    if (error instanceof ImportStorageError) throw error;
    // The stream broke mid-read (socket reset, timeout): storage is unavailable, so retryable.
    throw unavailable();
  }
  try {
    return new Uint8Array(Buffer.concat(chunks, total));
  } catch {
    throw new ImportStorageError('body_failed');
  }
}

@Injectable()
export class ImportStorage implements OnModuleDestroy {
  private readonly config: ApiStorageConfig | undefined;
  private readonly devBucket: boolean;
  private internal: S3Client | undefined;
  private bucketReady: Promise<void> | undefined;

  constructor(@Inject(API_CONFIG) config: ApiConfig) {
    this.config = config.storage;
    this.devBucket = config.nodeEnv === 'development' || config.nodeEnv === 'test';
  }

  get available(): boolean {
    return this.config !== undefined;
  }

  importKey(tenantId: string, importId: string): string {
    return `tenants/${id(tenantId)}/imports/${id(importId)}.xlsx`;
  }

  packageImportKey(tenantId: string, importId: string): string {
    return `tenants/${id(tenantId)}/package-imports/${id(importId)}.xlsx`;
  }

  productImportKey(tenantId: string, importId: string): string {
    return `tenants/${id(tenantId)}/product-imports/${id(importId)}.xlsx`;
  }

  assertImportKey(tenantId: string, key: string, folder = 'imports'): void {
    const pattern = `tenants/${id(tenantId)}/${folder}/${UUID}\\.xlsx`;
    if (key.includes('..') || new RegExp(`^${pattern}$`, 'u').exec(key)?.[0] !== key)
      throw new ImportStorageError('invalid_key');
  }

  assertPackageImportKey(tenantId: string, key: string): void {
    this.assertImportKey(tenantId, key, 'package-imports');
  }

  assertProductImportKey(tenantId: string, key: string): void {
    this.assertImportKey(tenantId, key, 'product-imports');
  }

  /** A customer import key, a package import key or a product import key, nothing else. */
  private assertAnyKey(tenantId: string, key: string): void {
    if (key.includes('/product-imports/')) this.assertProductImportKey(tenantId, key);
    else if (key.includes('/package-imports/')) this.assertPackageImportKey(tenantId, key);
    else this.assertImportKey(tenantId, key);
  }

  async putObject(tenantId: string, key: string, bytes: Uint8Array): Promise<void> {
    this.assertAnyKey(tenantId, key);
    if (!(bytes instanceof Uint8Array)) throw new ImportStorageError('body_failed');
    if (bytes.byteLength > IMPORT_MAX_BYTES) throw new ImportStorageError('body_too_large');
    const config = this.require();
    try {
      await this.ensureDevBucket();
      await this.internalClient(config).send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: bytes,
          ContentLength: bytes.byteLength,
          ContentType: XLSX_CONTENT_TYPE,
          CacheControl: NO_STORE,
        }),
      );
    } catch {
      throw unavailable();
    }
  }

  /** The stored bytes, or undefined when the object is gone (expired or purged). */
  async getObject(tenantId: string, key: string): Promise<Uint8Array | undefined> {
    this.assertAnyKey(tenantId, key);
    const config = this.require();
    const client = this.internalClient(config);
    try {
      await this.ensureDevBucket();
      const head = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }));
      if ((head.ContentLength ?? 0) > IMPORT_MAX_BYTES)
        throw new ImportStorageError('body_too_large');
    } catch (error) {
      if (error instanceof ImportStorageError) throw error;
      if (notFound(error)) return undefined;
      throw unavailable();
    }
    let body: unknown;
    try {
      body = (await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))).Body;
    } catch (error) {
      if (notFound(error)) return undefined;
      throw unavailable();
    }
    if (body === undefined) throw new ImportStorageError('body_failed');
    return collectBody(body as Readable | Uint8Array);
  }

  async deleteObject(tenantId: string, key: string): Promise<void> {
    this.assertAnyKey(tenantId, key);
    const config = this.require();
    try {
      await this.ensureDevBucket();
      await this.internalClient(config).send(
        new DeleteObjectCommand({ Bucket: config.bucket, Key: key }),
      );
    } catch (error) {
      if (!notFound(error)) throw unavailable();
    }
  }

  onModuleDestroy(): void {
    this.internal?.destroy();
  }

  private async ensureDevBucket(): Promise<void> {
    if (!this.devBucket) return;
    this.bucketReady ??= this.ensureBucket().catch((error: unknown) => {
      this.bucketReady = undefined;
      throw error;
    });
    return this.bucketReady;
  }

  private async ensureBucket(): Promise<void> {
    const config = this.require();
    const client = this.internalClient(config);
    try {
      await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
      return;
    } catch (error) {
      if (!notFound(error) && nameOf(error) !== 'NoSuchBucket') throw error;
    }
    try {
      await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
    } catch (error) {
      if (nameOf(error) !== 'BucketAlreadyOwnedByYou') throw error;
    }
  }

  private require(): ApiStorageConfig {
    if (this.config === undefined) throw unavailable();
    return this.config;
  }

  private internalClient(config: ApiStorageConfig): S3Client {
    return (this.internal ??= new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey(),
      },
    }));
  }
}
