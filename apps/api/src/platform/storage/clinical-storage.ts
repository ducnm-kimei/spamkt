// Clinical photo object storage (S3-12g, US-CUS-09/10, invariant 7): the only code that talks S3
// for before/after photos. Keys are always `tenants/<tenant_id>/clinical/<customer_id>/…`, chosen by
// the server, same pattern as branding-storage.ts:
//   - upload: presigned POST for ONE server-chosen key `…/incoming/<uploadId>`, exact Content-Type
//     (jpeg/png/heic), content-length-range 1..15 MiB, valid 300 s. No presigned PUT, no client key.
//   - stored photo: `…/<photoId>.<jpg|png|heic>`, written by the server after the content check and
//     metadata removal; private bucket, inline GET URLs valid ≤ 300 s with the content type forced.
// Clients are created on first use. Keys, signed URLs and credentials are never logged; errors carry
// fixed text only and a store failure logs (LOG.storageDegraded) the error type and status only.
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { type AppLogger, LOG } from '@spamkt/logger';
import { v7 as uuidv7 } from 'uuid';
import { API_CONFIG, type ApiConfig, type ApiStorageConfig } from '../config/config.module.js';
import { AppException } from '../errors/problem.filter.js';
import { LOGGER } from '../logger/http-logging.js';

export const CLINICAL_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/heic'] as const;
export type ClinicalPhotoType = (typeof CLINICAL_PHOTO_TYPES)[number];
export const CLINICAL_MAX_BYTES = 15 * 1024 * 1024;
export const CLINICAL_UPLOAD_EXPIRY_SECONDS = 300;
export const CLINICAL_READ_EXPIRY_SECONDS = 300;
const EXT: Record<ClinicalPhotoType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/heic': 'heic',
};

export interface ClinicalUpload {
  readonly uploadId: string;
  /** POST target (the browser-reachable endpoint). */
  readonly url: string;
  /** Form fields to send before the file, unchanged. */
  readonly fields: Readonly<Record<string, string>>;
  readonly expiresAt: Date;
}

/** A key, id or content type outside the clinical key shapes of the caller's tenant. */
export class ClinicalKeyError extends Error {
  override readonly name = 'ClinicalKeyError';
  constructor() {
    super('invalid clinical object key');
  }
}

/** The uploaded object is larger than CLINICAL_MAX_BYTES. */
export class ClinicalUploadTooLargeError extends Error {
  override readonly name = 'ClinicalUploadTooLargeError';
  constructor() {
    super('clinical upload too large');
  }
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const id = (value: string): string => {
  const lower = value.toLowerCase();
  if (!new RegExp(`^${UUID}$`).test(lower)) throw new ClinicalKeyError();
  return lower;
};
const ext = (mime: string): string => {
  const found = (CLINICAL_PHOTO_TYPES as readonly string[]).includes(mime);
  if (!found) throw new ClinicalKeyError();
  return EXT[mime as ClinicalPhotoType];
};
const matches = (key: string, pattern: string) =>
  !key.includes('..') && new RegExp(`^${pattern}$`).exec(key)?.[0] === key;

const statusOf = (error: unknown): number | undefined =>
  (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
const nameOf = (error: unknown): string | undefined => (error as { name?: string } | null)?.name;
const notFound = (error: unknown) =>
  statusOf(error) === 404 || nameOf(error) === 'NotFound' || nameOf(error) === 'NoSuchKey';
const unavailable = () => new AppException(503, 'STORAGE_UNAVAILABLE', undefined, { quiet: true });

@Injectable()
export class ClinicalStorage {
  private readonly config: ApiStorageConfig | undefined;
  private readonly devBucket: boolean;
  private internal: S3Client | undefined;
  private signer: S3Client | undefined;
  private bucketReady: Promise<void> | undefined;

  constructor(
    @Inject(API_CONFIG) config: ApiConfig,
    @Optional() @Inject(LOGGER) private readonly logger?: AppLogger,
  ) {
    this.config = config.storage;
    this.devBucket = config.nodeEnv === 'development' || config.nodeEnv === 'test';
  }

  /** True when STORAGE_* is configured. */
  get available(): boolean {
    return this.config !== undefined;
  }

  uploadKey(tenantId: string, customerId: string, uploadId: string): string {
    return `tenants/${id(tenantId)}/clinical/${id(customerId)}/incoming/${id(uploadId)}`;
  }

  photoKey(tenantId: string, customerId: string, photoId: string, mime: ClinicalPhotoType): string {
    return `tenants/${id(tenantId)}/clinical/${id(customerId)}/${id(photoId)}.${ext(mime)}`;
  }

  assertUploadKey(tenantId: string, customerId: string, key: string): void {
    const pattern = `tenants/${id(tenantId)}/clinical/${id(customerId)}/incoming/${UUID}`;
    if (!matches(key, pattern)) throw new ClinicalKeyError();
  }

  assertPhotoKey(tenantId: string, customerId: string, key: string): void {
    const pattern = `tenants/${id(tenantId)}/clinical/${id(customerId)}/${UUID}\\.(jpg|png|heic)`;
    if (!matches(key, pattern)) throw new ClinicalKeyError();
  }

  /** The customer segment of a key under the caller's tenant (shape checked by the asserts). */
  private customerOf(tenantId: string, key: string): string {
    const prefix = `tenants/${id(tenantId)}/clinical/`;
    if (!key.startsWith(prefix)) throw new ClinicalKeyError();
    return key.slice(prefix.length, prefix.length + 36);
  }

  /** A presigned POST for one new upload key. The declared type is NOT trusted: the caller must
   * sniff and scrub the bytes (clinical-image.ts) before storing a photo. */
  async createUpload(
    tenantId: string,
    customerId: string,
    contentType: ClinicalPhotoType,
  ): Promise<ClinicalUpload> {
    const config = this.require();
    ext(contentType);
    const uploadId = uuidv7();
    const key = this.uploadKey(tenantId, customerId, uploadId);
    const now = Date.now();
    await this.ensureDevBucket();
    try {
      const post = await createPresignedPost(this.signingClient(config), {
        Bucket: config.bucket,
        Key: key,
        Expires: CLINICAL_UPLOAD_EXPIRY_SECONDS,
        Fields: { 'Content-Type': contentType },
        Conditions: [['content-length-range', 1, CLINICAL_MAX_BYTES]],
      });
      const expiresAt = new Date(now + CLINICAL_UPLOAD_EXPIRY_SECONDS * 1000);
      return { uploadId, url: post.url, fields: post.fields, expiresAt };
    } catch (error) {
      throw this.fail(error);
    }
  }

  /** The uploaded bytes, undefined when absent; ClinicalUploadTooLargeError above the cap. */
  async readUpload(
    tenantId: string,
    customerId: string,
    uploadId: string,
  ): Promise<Uint8Array | undefined> {
    const config = this.require();
    const key = this.uploadKey(tenantId, customerId, uploadId);
    await this.ensureDevBucket();
    const client = this.internalClient(config);
    try {
      const head = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }));
      if ((head.ContentLength ?? 0) > CLINICAL_MAX_BYTES) throw new ClinicalUploadTooLargeError();
      const got = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of (got.Body ?? []) as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.byteLength;
        if (total > CLINICAL_MAX_BYTES) {
          (got.Body as { destroy?: () => void } | undefined)?.destroy?.();
          throw new ClinicalUploadTooLargeError();
        }
        chunks.push(chunk);
      }
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.byteLength;
      }
      return bytes;
    } catch (error) {
      if (error instanceof ClinicalUploadTooLargeError) throw error;
      if (notFound(error)) return undefined;
      throw this.fail(error);
    }
  }

  /** Writes the scrubbed photo at its final key and returns that key. */
  async putPhoto(
    tenantId: string,
    customerId: string,
    photoId: string,
    mime: ClinicalPhotoType,
    bytes: Uint8Array,
  ): Promise<string> {
    const config = this.require();
    const key = this.photoKey(tenantId, customerId, photoId, mime);
    await this.ensureDevBucket();
    try {
      await this.internalClient(config).send(
        new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: bytes, ContentType: mime }),
      );
      return key;
    } catch (error) {
      throw this.fail(error);
    }
  }

  /** Idempotent delete of an upload or photo key of the caller's tenant (absent = done). */
  async deleteObject(tenantId: string, key: string): Promise<void> {
    const customerId = this.customerOf(tenantId, key);
    try {
      this.assertPhotoKey(tenantId, customerId, key);
    } catch {
      this.assertUploadKey(tenantId, customerId, key);
    }
    const config = this.require();
    try {
      await this.internalClient(config).send(
        new DeleteObjectCommand({ Bucket: config.bucket, Key: key }),
      );
    } catch (error) {
      if (!notFound(error)) throw this.fail(error);
    }
  }

  /** A short-lived inline GET URL for a stored photo, the response type forced to `mime`. */
  async createReadUrl(tenantId: string, key: string, mime: ClinicalPhotoType): Promise<string> {
    const customerId = this.customerOf(tenantId, key);
    this.assertPhotoKey(tenantId, customerId, key);
    if (!key.endsWith(`.${ext(mime)}`)) throw new ClinicalKeyError();
    const config = this.require();
    try {
      return await getSignedUrl(
        this.signingClient(config),
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ResponseContentType: mime,
          ResponseContentDisposition: 'inline',
          // S3-18g; US-CUS-09; invariant 7: the browser must not keep a skin/health photo in its HTTP cache
          ResponseCacheControl: 'private, no-store, max-age=0',
        }),
        { expiresIn: CLINICAL_READ_EXPIRY_SECONDS },
      );
    } catch (error) {
      throw this.fail(error);
    }
  }

  /** Creates the bucket only when HeadBucket says 404 (development and tests). */
  async ensureBucket(): Promise<void> {
    const config = this.require();
    const client = this.internalClient(config);
    try {
      await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
      return;
    } catch (error) {
      if (!notFound(error) && nameOf(error) !== 'NoSuchBucket') throw this.fail(error);
    }
    try {
      await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
    } catch (error) {
      if (nameOf(error) !== 'BucketAlreadyOwnedByYou') throw this.fail(error);
    }
  }

  private ensureDevBucket(): Promise<void> {
    if (!this.devBucket) return Promise.resolve();
    this.bucketReady ??= this.ensureBucket().catch((error: unknown) => {
      this.bucketReady = undefined;
      throw error;
    });
    return this.bucketReady;
  }

  /** The fixed-text 503; logs only the error type and HTTP status, never a message, key or URL. */
  private fail(error: unknown): AppException {
    if (error instanceof AppException) return error;
    this.logger?.warn(LOG.storageDegraded, { err: error, statusCode: statusOf(error) });
    return unavailable();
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
