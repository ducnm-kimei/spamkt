// Branding object storage boundary (S1-12e): the only code that talks S3 for tenant branding. Keys
// are always `tenants/<tenant_id>/branding/<uuid>` (CLAUDE.md, file storage), chosen by the server;
// a key from a client is accepted only if it has exactly that shape under the caller's tenant.
//   - upload: presigned POST for ONE server-chosen key, exact Content-Type (png/jpeg/webp) and
//     content-length-range 1..1 MiB, valid for 5 minutes. No presigned PUT, no client-chosen key.
//   - read: private bucket, GET URLs valid for 5 minutes.
// Two endpoints: STORAGE_ENDPOINT (api -> store, head/ensureBucket) and STORAGE_PUBLIC_ENDPOINT
// (what browsers reach; baked into signed URLs). Signing is offline. Clients are created on first
// use, so offline `make gen` and tenants without branding never need the store. Credentials and
// signed URLs are never logged here and errors carry fixed text only.
import {
  CreateBucketCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  GetObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import { API_CONFIG, type ApiConfig, type ApiStorageConfig } from '../config/config.module.js';
import { AppException } from '../errors/problem.filter.js';

export const LOGO_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type LogoContentType = (typeof LOGO_CONTENT_TYPES)[number];
export const LOGO_MAX_BYTES = 1024 * 1024;
export const UPLOAD_EXPIRY_SECONDS = 300;
export const READ_EXPIRY_SECONDS = 300;

export interface LogoUpload {
  /** POST target (the browser-reachable endpoint). */
  readonly url: string;
  /** Form fields to send before the file, unchanged. */
  readonly fields: Readonly<Record<string, string>>;
  /** Object key to store in settings after the upload. */
  readonly key: string;
  readonly expiresAt: Date;
}

/** A key outside the caller's `tenants/<tenant_id>/branding/<uuid>` prefix or of another shape. */
export class BrandingKeyError extends Error {
  override readonly name = 'BrandingKeyError';
  constructor() {
    super('invalid branding object key');
  }
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const brandingPrefix = (tenantId: string) => `tenants/${tenantId.toLowerCase()}/branding/`;
const unavailable = () => new AppException(503, 'STORAGE_UNAVAILABLE', undefined, { quiet: true });

@Injectable()
export class BrandingStorage {
  private readonly config: ApiStorageConfig | undefined;
  private internal: S3Client | undefined;
  private signer: S3Client | undefined;

  constructor(@Inject(API_CONFIG) config: ApiConfig) {
    this.config = config.storage;
  }

  /** True when STORAGE_* is configured. */
  get available(): boolean {
    return this.config !== undefined;
  }

  /** A fresh server-chosen key for the tenant's logo. */
  newLogoKey(tenantId: string): string {
    return `${brandingPrefix(tenantId)}${uuidv7()}`;
  }

  /** Throws BrandingKeyError unless `key` is exactly tenants/<tenantId>/branding/<uuid>. */
  assertLogoKey(tenantId: string, key: string): void {
    const pattern = new RegExp(
      `^${brandingPrefix(tenantId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${UUID}$`,
    );
    if (!pattern.test(key)) throw new BrandingKeyError();
  }

  async createLogoUpload(tenantId: string, contentType: LogoContentType): Promise<LogoUpload> {
    const config = this.require();
    if (!LOGO_CONTENT_TYPES.includes(contentType)) throw new BrandingKeyError();
    const key = this.newLogoKey(tenantId);
    try {
      const post = await createPresignedPost(this.signingClient(config), {
        Bucket: config.bucket,
        Key: key,
        Expires: UPLOAD_EXPIRY_SECONDS,
        Fields: { 'Content-Type': contentType },
        Conditions: [['content-length-range', 1, LOGO_MAX_BYTES]],
      });
      return {
        url: post.url,
        fields: post.fields,
        key,
        expiresAt: new Date(Date.now() + UPLOAD_EXPIRY_SECONDS * 1000),
      };
    } catch {
      throw unavailable();
    }
  }

  /** A short-lived GET URL for the tenant's own logo object. */
  async createReadUrl(tenantId: string, key: string): Promise<string> {
    const config = this.require();
    this.assertLogoKey(tenantId, key);
    try {
      return await getSignedUrl(
        this.signingClient(config),
        new GetObjectCommand({ Bucket: config.bucket, Key: key }),
        { expiresIn: READ_EXPIRY_SECONDS },
      );
    } catch {
      throw unavailable();
    }
  }

  /** Size and content type of the stored object, or undefined when it does not exist. */
  async headLogo(
    tenantId: string,
    key: string,
  ): Promise<{ size: number; contentType: string | undefined } | undefined> {
    const config = this.require();
    this.assertLogoKey(tenantId, key);
    try {
      const head = await this.internalClient(config).send(
        new HeadObjectCommand({ Bucket: config.bucket, Key: key }),
      );
      return { size: head.ContentLength ?? 0, contentType: head.ContentType };
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode;
      if (status === 404) return undefined;
      throw unavailable();
    }
  }

  /** Creates the bucket when absent. Development and tests only; production buckets are provisioned. */
  async ensureBucket(): Promise<void> {
    const config = this.require();
    const client = this.internalClient(config);
    try {
      await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
    } catch {
      await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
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
