import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Readable } from 'node:stream';
import { API_CONFIG, type ApiConfig, type ApiStorageConfig } from '../config/config.module.js';
import { AppException } from '../errors/problem.filter.js';

const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const NO_STORE = 'private, no-store, max-age=0';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
// 64 MiB bounds stream buffering while allowing about 3.2 KiB per row at the 20,000-row limit.
const MAX_EXPORT_BYTES = 64 * 1024 * 1024;

export class ExportStorageError extends Error {
  override readonly name = 'ExportStorageError';

  constructor(readonly code: 'invalid_key' | 'invalid_expiry' | 'body_too_large' | 'body_failed') {
    super(
      {
        invalid_key: 'invalid customer export object key',
        invalid_expiry: 'invalid customer export URL expiry',
        body_too_large: 'customer export object too large',
        body_failed: 'customer export body failed',
      }[code],
    );
  }
}

const id = (value: string): string => {
  const lower = value.toLowerCase();
  if (lower.length !== 36 || !new RegExp(`^${UUID}$`, 'u').test(lower))
    throw new ExportStorageError('invalid_key');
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
    if (body.byteLength > MAX_EXPORT_BYTES) throw new ExportStorageError('body_too_large');
    return body;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of body) {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (!(bytes instanceof Uint8Array)) throw new ExportStorageError('body_failed');
      total += bytes.byteLength;
      if (total > MAX_EXPORT_BYTES) {
        body.destroy();
        throw new ExportStorageError('body_too_large');
      }
      chunks.push(Buffer.from(bytes));
    }
  } catch (error) {
    body.destroy();
    if (error instanceof ExportStorageError) throw error;
    throw new ExportStorageError('body_failed');
  }
  try {
    return Buffer.concat(chunks, total);
  } catch {
    throw new ExportStorageError('body_failed');
  }
}

@Injectable()
export class ExportStorage implements OnModuleDestroy {
  private readonly config: ApiStorageConfig | undefined;
  private readonly devBucket: boolean;
  private internal: S3Client | undefined;
  private signer: S3Client | undefined;
  private bucketReady: Promise<void> | undefined;

  constructor(@Inject(API_CONFIG) config: ApiConfig) {
    this.config = config.storage;
    this.devBucket = config.nodeEnv === 'development' || config.nodeEnv === 'test';
  }

  get available(): boolean {
    return this.config !== undefined;
  }

  exportKey(tenantId: string, exportId: string): string {
    return `tenants/${id(tenantId)}/exports/${id(exportId)}.xlsx`;
  }

  assertExportKey(tenantId: string, key: string): void {
    const pattern = `tenants/${id(tenantId)}/exports/${UUID}\\.xlsx`;
    if (key.includes('..') || new RegExp(`^${pattern}$`, 'u').exec(key)?.[0] !== key)
      throw new ExportStorageError('invalid_key');
  }

  async putObject(tenantId: string, key: string, body: Readable | Uint8Array): Promise<void> {
    this.assertExportKey(tenantId, key);
    const config = this.require();
    const bytes = await collectBody(body);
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

  async deleteObject(tenantId: string, key: string): Promise<void> {
    this.assertExportKey(tenantId, key);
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

  async createReadUrl(tenantId: string, key: string, expiresSeconds: number): Promise<string> {
    this.assertExportKey(tenantId, key);
    if (
      !Number.isFinite(expiresSeconds) ||
      !Number.isInteger(expiresSeconds) ||
      expiresSeconds <= 0
    )
      throw new ExportStorageError('invalid_expiry');
    const config = this.require();
    try {
      return await getSignedUrl(
        this.signingClient(config),
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ResponseContentType: XLSX_CONTENT_TYPE,
          ResponseContentDisposition: 'attachment; filename="customer-export.xlsx"',
          ResponseCacheControl: NO_STORE,
        }),
        { expiresIn: Math.min(expiresSeconds, 300) },
      );
    } catch {
      throw unavailable();
    }
  }

  onModuleDestroy(): void {
    this.internal?.destroy();
    this.signer?.destroy();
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

  private client(config: ApiStorageConfig, endpoint: string): S3Client {
    return new S3Client({
      endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey(),
      },
    });
  }

  private internalClient(config: ApiStorageConfig): S3Client {
    return (this.internal ??= this.client(config, config.endpoint));
  }

  private signingClient(config: ApiStorageConfig): S3Client {
    return (this.signer ??= this.client(config, config.publicEndpoint));
  }
}
