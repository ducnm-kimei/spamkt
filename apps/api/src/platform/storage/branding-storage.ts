// Branding object storage boundary (S1-12e): the only code that talks S3 for tenant branding. Keys
// are always `tenants/<tenant_id>/branding/<uuid>` (CLAUDE.md, file storage), chosen by the server;
// a key from a client is accepted only if it has exactly that shape under the caller's tenant.
//   - upload: presigned POST for ONE server-chosen key, exact Content-Type (png/jpeg/webp) and
//     content-length-range 1..1 MiB, valid for 5 minutes. No presigned PUT, no client-chosen key.
//   - read: private bucket, GET URLs valid for 5 minutes.
// Two endpoints: STORAGE_ENDPOINT (api -> store, head/ensureBucket) and STORAGE_PUBLIC_ENDPOINT
// (what browsers reach; baked into signed URLs). Signing is offline. Clients are created on first
// use, so offline `make gen` and tenants without branding never need the store. Credentials and
// signed URLs are never logged here and errors carry fixed text only. A failure mapped to 503
// STORAGE_UNAVAILABLE logs (LOG.storageDegraded, redacted) the error type and HTTP status only.
import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { type AppLogger, LOG } from '@spamkt/logger';
import {
  BRAND_ICON_NAMES,
  type BrandIconName,
  LOGO_CONTENT_TYPES,
  PORTAL_IMAGE_MAX_BYTES,
  type PortalImageKind,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { API_CONFIG, type ApiConfig, type ApiStorageConfig } from '../config/config.module.js';
import { AppException } from '../errors/problem.filter.js';
import { LOGGER } from '../logger/http-logging.js';

export type LogoContentType = (typeof LOGO_CONTENT_TYPES)[number];
export const LOGO_MAX_BYTES = 1024 * 1024;
export const UPLOAD_EXPIRY_SECONDS = 300;
export const READ_EXPIRY_SECONDS = 300;

export { BRAND_ICON_NAMES, type BrandIconName };
/** The largest stored icon object read back (the biggest generated icon is far below it). */
export const ICON_MAX_BYTES = 512 * 1024;
export const ICON_VERSION_PATTERN = /^[0-9a-f]{20}$/;
const ICON_KEY_REST = /^icons\/([0-9a-f]{20})\/([a-z0-9-]+)\.png$/;
const isIconName = (name: string): name is BrandIconName =>
  (BRAND_ICON_NAMES as readonly string[]).includes(name);
const LIST_MAX_PAGES = 20;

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

/** A content type outside LOGO_CONTENT_TYPES. */
export class BrandingContentTypeError extends Error {
  override readonly name = 'BrandingContentTypeError';
  constructor() {
    super('unsupported logo content type');
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Throws BrandingKeyError unless the tenant id is a UUID (so it cannot add path segments). */
function brandingPrefix(tenantId: string): string {
  const id = tenantId.toLowerCase();
  if (!UUID.test(id)) throw new BrandingKeyError();
  return `tenants/${id}/branding/`;
}
const portalPrefix = (tenantId: string) => {
  if (tenantId.length !== 36) throw new BrandingKeyError();
  return brandingPrefix(tenantId).replace(/branding\/$/, 'portal/');
};
const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;

/** Detects png/jpeg/webp from the first bytes (16 are enough); undefined for anything else. */
export function detectLogoContentType(prefix: Uint8Array): LogoContentType | undefined {
  const at = (i: number, ...bytes: number[]) => bytes.every((b, n) => prefix[i + n] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return undefined;
}

const statusOf = (error: unknown): number | undefined =>
  (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
const nameOf = (error: unknown): string | undefined => (error as { name?: string } | null)?.name;
const unavailable = () => new AppException(503, 'STORAGE_UNAVAILABLE', undefined, { quiet: true });

@Injectable()
export class BrandingStorage {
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
    // Development and tests create the bucket on first use; production buckets are provisioned.
    this.devBucket = config.nodeEnv === 'development' || config.nodeEnv === 'test';
  }

  /** True when STORAGE_* is configured. */
  get available(): boolean {
    return this.config !== undefined;
  }

  assertPortalUploadKey(tenantId: string, key: string): void {
    const prefix = `${portalPrefix(tenantId)}uploads/`;
    const suffix = key.slice(prefix.length);
    if (!key.startsWith(prefix) || suffix.length !== 36 || !UUID.test(suffix))
      throw new BrandingKeyError();
  }

  assertPortalAssetKey(tenantId: string, key: string): void {
    const prefix = portalPrefix(tenantId);
    const match = /^([0-9a-f-]{36})\.(png|jpg|webp)$/.exec(key.slice(prefix.length));
    if (
      !key.startsWith(prefix) ||
      !match ||
      match[0] !== key.slice(prefix.length) ||
      !UUID.test(match[1]!)
    )
      throw new BrandingKeyError();
  }

  async createPortalUpload(tenantId: string, kind: PortalImageKind, contentType: LogoContentType) {
    const key = `${portalPrefix(tenantId)}uploads/${uuidv7()}`;
    const config = this.require();
    if (!LOGO_CONTENT_TYPES.includes(contentType)) throw new BrandingContentTypeError();
    await this.ensureDevBucket();
    try {
      const post = await createPresignedPost(this.signingClient(config), {
        Bucket: config.bucket,
        Key: key,
        Expires: UPLOAD_EXPIRY_SECONDS,
        Fields: { 'Content-Type': contentType },
        Conditions: [['content-length-range', 1, PORTAL_IMAGE_MAX_BYTES[kind]]],
      });
      return {
        ...post,
        uploadKey: key,
        expiresAt: new Date(Date.now() + UPLOAD_EXPIRY_SECONDS * 1000).toISOString(),
      };
    } catch (error) {
      throw this.fail(error);
    }
  }

  async readPortalUpload(
    tenantId: string,
    key: string,
    maxBytes: number,
  ): Promise<Uint8Array | 'too_large' | undefined> {
    this.assertPortalUploadKey(tenantId, key);
    const config = this.require();
    await this.ensureDevBucket();
    try {
      const input = { Bucket: config.bucket, Key: key };
      const head = await this.internalClient(config).send(new HeadObjectCommand(input));
      if (!head.ContentLength || head.ContentLength > maxBytes) return 'too_large';
      const got = await this.internalClient(config).send(new GetObjectCommand(input));
      // The slot remains client-writable; HEAD is only an early check, not a guarantee about GET.
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of got.Body as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > maxBytes) {
          (got.Body as { destroy?: () => void }).destroy?.();
          return 'too_large';
        }
        chunks.push(chunk);
      }
      return size === 0 ? 'too_large' : Buffer.concat(chunks);
    } catch (error) {
      if (statusOf(error) === 404 || nameOf(error) === 'NoSuchKey') return undefined;
      throw this.fail(error);
    }
  }

  async putPortalAsset(
    tenantId: string,
    bytes: Uint8Array,
    type: LogoContentType,
  ): Promise<string> {
    const key = `${portalPrefix(tenantId)}${uuidv7()}.${extension[type]}`;
    const config = this.require();
    await this.ensureDevBucket();
    try {
      await this.internalClient(config).send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: bytes,
          ContentType: type,
        }),
      );
      return key;
    } catch (error) {
      throw this.fail(error);
    }
  }

  async createPortalReadUrl(tenantId: string, key: string): Promise<string> {
    this.assertPortalAssetKey(tenantId, key);
    const config = this.require();
    const type = key.endsWith('.png')
      ? 'image/png'
      : key.endsWith('.jpg')
        ? 'image/jpeg'
        : 'image/webp';
    try {
      return await getSignedUrl(
        this.signingClient(config),
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ResponseContentType: type,
          ResponseContentDisposition: 'attachment; filename="brand"',
        }),
        { expiresIn: 3600 },
      );
    } catch (error) {
      throw this.fail(error);
    }
  }

  async deletePortalObject(tenantId: string, key: string): Promise<void> {
    try {
      try {
        this.assertPortalAssetKey(tenantId, key);
      } catch {
        this.assertPortalUploadKey(tenantId, key);
      }
      const config = this.require();
      await this.internalClient(config).send(
        new DeleteObjectCommand({ Bucket: config.bucket, Key: key }),
      );
    } catch (error) {
      if (!(error instanceof BrandingKeyError)) this.fail(error);
    }
  }

  /** A fresh server-chosen key for a verified logo (never client-writable). */
  newLogoKey(tenantId: string): string {
    return `${brandingPrefix(tenantId)}${uuidv7()}`;
  }

  /** A fresh server-chosen key for an upload slot (client-writable until the form expires). */
  newUploadKey(tenantId: string): string {
    return `${brandingPrefix(tenantId)}uploads/${uuidv7()}`;
  }

  /** Throws BrandingKeyError unless `key` is exactly tenants/<tenantId>/branding/<uuid> (a logo key). */
  assertLogoKey(tenantId: string, key: string): void {
    const prefix = brandingPrefix(tenantId);
    if (!key.startsWith(prefix) || !UUID.test(key.slice(prefix.length)))
      throw new BrandingKeyError();
  }

  /** Throws BrandingKeyError unless `key` is exactly tenants/<tenantId>/branding/uploads/<uuid>. */
  assertUploadKey(tenantId: string, key: string): void {
    const prefix = `${brandingPrefix(tenantId)}uploads/`;
    if (!key.startsWith(prefix) || !UUID.test(key.slice(prefix.length)))
      throw new BrandingKeyError();
  }

  /** `tenants/<tenantId>/branding/icons/<20 hex>/<known name>.png` exactly. */
  assertIconKey(tenantId: string, key: string): void {
    const prefix = brandingPrefix(tenantId);
    const match = key.startsWith(prefix) ? ICON_KEY_REST.exec(key.slice(prefix.length)) : null;
    if (!match || !isIconName(match[2]!)) throw new BrandingKeyError();
  }

  /** `tenants/<tenantId>/branding/icons/<version>/`; BrandingKeyError on a bad tenant or version. */
  iconPrefix(tenantId: string, version: string): string {
    const prefix = brandingPrefix(tenantId);
    if (!ICON_VERSION_PATTERN.test(version)) throw new BrandingKeyError();
    return `${prefix}icons/${version}/`;
  }

  iconKey(tenantId: string, version: string, name: BrandIconName): string {
    if (!isIconName(name)) throw new BrandingKeyError();
    return `${this.iconPrefix(tenantId, version)}${name}.png`;
  }

  /** Any branding object shape (object operations serving upload slots, logos and icons). */
  private assertObjectKey(tenantId: string, key: string): void {
    try {
      this.assertLogoKey(tenantId, key);
    } catch {
      try {
        this.assertUploadKey(tenantId, key);
      } catch {
        this.assertIconKey(tenantId, key);
      }
    }
  }

  /**
   * Server-side copy of an upload object to a fresh logo key with the content type forced. The caller
   * must verify the COPY's bytes; the upload key stays client-writable until its form expires.
   * Returns undefined when the upload is absent.
   */
  async copyUploadToLogo(
    tenantId: string,
    uploadKey: string,
    contentType: LogoContentType,
  ): Promise<string | undefined> {
    const config = this.require();
    this.assertUploadKey(tenantId, uploadKey);
    await this.ensureDevBucket();
    const key = this.newLogoKey(tenantId);
    try {
      await this.internalClient(config).send(
        new CopyObjectCommand({
          Bucket: config.bucket,
          Key: key,
          CopySource: `${config.bucket}/${uploadKey.split('/').map(encodeURIComponent).join('/')}`,
          MetadataDirective: 'REPLACE',
          ContentType: contentType,
        }),
      );
      return key;
    } catch (error) {
      if (statusOf(error) === 404 || nameOf(error) === 'NoSuchKey') return undefined;
      throw this.fail(error);
    }
  }

  /**
   * A presigned POST for one new logo key. The declared Content-Type is NOT trusted: the policy only
   * pins the header the browser sends. S1-12f MUST verify the uploaded bytes (readLogoPrefix +
   * detectLogoContentType) before associating the key with the tenant, and reads must be served with
   * `X-Content-Type-Options: nosniff` and attachment-safe headers.
   */
  async createLogoUpload(tenantId: string, contentType: LogoContentType): Promise<LogoUpload> {
    const config = this.require();
    if (!LOGO_CONTENT_TYPES.includes(contentType)) throw new BrandingContentTypeError();
    const key = this.newUploadKey(tenantId);
    const now = new Date();
    await this.ensureDevBucket();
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
        expiresAt: new Date(now.getTime() + UPLOAD_EXPIRY_SECONDS * 1000),
      };
    } catch (error) {
      throw this.fail(error);
    }
  }

  /**
   * A short-lived GET URL for the tenant's own logo object. The response is forced to the verified
   * image type (when given) and `Content-Disposition: attachment`, so even bytes swapped after
   * verification can never be rendered as HTML.
   */
  async createReadUrl(
    tenantId: string,
    key: string,
    contentType?: LogoContentType,
  ): Promise<string> {
    const config = this.require();
    this.assertLogoKey(tenantId, key);
    try {
      return await getSignedUrl(
        this.signingClient(config),
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ResponseContentDisposition: 'attachment; filename="logo"',
          ...(contentType === undefined ? {} : { ResponseContentType: contentType }),
        }),
        { expiresIn: READ_EXPIRY_SECONDS },
      );
    } catch (error) {
      throw this.fail(error);
    }
  }

  /** Size and the DECLARED content type of the stored object (untrusted, see createLogoUpload), or
   * undefined when it does not exist. */
  async headLogo(
    tenantId: string,
    key: string,
  ): Promise<{ size: number; contentType: string | undefined } | undefined> {
    const config = this.require();
    this.assertObjectKey(tenantId, key);
    await this.ensureDevBucket();
    try {
      const head = await this.internalClient(config).send(
        new HeadObjectCommand({ Bucket: config.bucket, Key: key }),
      );
      return { size: head.ContentLength ?? 0, contentType: head.ContentType };
    } catch (error) {
      if (statusOf(error) === 404) return undefined;
      throw this.fail(error);
    }
  }

  /** The first `bytes` (default 16) of the stored object by range GET, undefined when absent. */
  async readLogoPrefix(tenantId: string, key: string, bytes = 16): Promise<Uint8Array | undefined> {
    const config = this.require();
    this.assertObjectKey(tenantId, key);
    await this.ensureDevBucket();
    try {
      const got = await this.internalClient(config).send(
        new GetObjectCommand({ Bucket: config.bucket, Key: key, Range: `bytes=0-${bytes - 1}` }),
      );
      return (await got.Body?.transformToByteArray()) ?? new Uint8Array();
    } catch (error) {
      if (statusOf(error) === 404) return undefined;
      throw this.fail(error);
    }
  }

  /** Best effort: removes a logo object; any failure (store down, absent) is swallowed. */
  async deleteLogo(tenantId: string, key: string): Promise<void> {
    try {
      const config = this.require();
      this.assertObjectKey(tenantId, key);
      await this.internalClient(config).send(
        new DeleteObjectCommand({ Bucket: config.bucket, Key: key }),
      );
    } catch (error) {
      if (!(error instanceof BrandingKeyError)) this.fail(error);
    }
  }

  /**
   * The stored logo (a logo key only) up to `maxBytes`: 'too_large' once the running size passes the
   * cap, undefined when absent.
   */
  async readLogoBytes(
    tenantId: string,
    key: string,
    maxBytes = LOGO_MAX_BYTES,
  ): Promise<Uint8Array | 'too_large' | undefined> {
    this.require();
    this.assertLogoKey(tenantId, key);
    return this.readBounded(key, maxBytes);
  }

  /** One stored icon of the tenant's set up to `maxBytes`; the key is built from `tenantId` only. */
  async readIconBytes(
    tenantId: string,
    version: string,
    name: BrandIconName,
    maxBytes = ICON_MAX_BYTES,
  ): Promise<Uint8Array | 'too_large' | undefined> {
    return this.readBounded(this.iconKey(tenantId, version, name), maxBytes);
  }

  private async readBounded(
    key: string,
    maxBytes: number,
  ): Promise<Uint8Array | 'too_large' | undefined> {
    const config = this.require();
    await this.ensureDevBucket();
    try {
      const got = await this.internalClient(config).send(
        new GetObjectCommand({ Bucket: config.bucket, Key: key }),
      );
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of got.Body as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > maxBytes) {
          (got.Body as { destroy?: () => void }).destroy?.();
          return 'too_large';
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      if (statusOf(error) === 404 || nameOf(error) === 'NoSuchKey') return undefined;
      throw this.fail(error);
    }
  }

  async putIconObject(tenantId: string, key: string, bytes: Uint8Array): Promise<void> {
    const config = this.require();
    this.assertIconKey(tenantId, key);
    await this.ensureDevBucket();
    try {
      await this.internalClient(config).send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: bytes,
          ContentType: 'image/png',
        }),
      );
    } catch (error) {
      throw this.fail(error);
    }
  }

  /** Writes all five icons of one version in order; on any failure removes the set and rethrows. */
  async putIconSet(
    tenantId: string,
    version: string,
    files: Readonly<Record<BrandIconName, Uint8Array>>,
  ): Promise<void> {
    try {
      for (const name of BRAND_ICON_NAMES) {
        await this.putIconObject(tenantId, this.iconKey(tenantId, version, name), files[name]);
      }
    } catch (error) {
      await this.deleteIconSet(tenantId, version);
      throw error;
    }
  }

  /** Best effort, never throws: removes the five icon objects of one version. */
  async deleteIconSet(tenantId: string, version: string): Promise<void> {
    try {
      for (const name of BRAND_ICON_NAMES) {
        await this.deleteLogo(tenantId, this.iconKey(tenantId, version, name));
      }
    } catch {
      // an invalid tenant or version: nothing to delete
    }
  }

  /** Every object under the tenant's branding prefix (at most 20 pages). */
  async listBranding(tenantId: string): Promise<{ key: string; lastModified: Date }[]> {
    const config = this.require();
    const prefix = brandingPrefix(tenantId);
    await this.ensureDevBucket();
    const found: { key: string; lastModified: Date }[] = [];
    try {
      let token: string | undefined;
      for (let page = 0; page < LIST_MAX_PAGES; page += 1) {
        const out = await this.internalClient(config).send(
          new ListObjectsV2Command({
            Bucket: config.bucket,
            Prefix: prefix,
            ...(token === undefined ? {} : { ContinuationToken: token }),
          }),
        );
        for (const entry of out.Contents ?? []) {
          if (entry.Key !== undefined && entry.LastModified !== undefined)
            found.push({ key: entry.Key, lastModified: entry.LastModified });
        }
        token = out.NextContinuationToken;
        if (!out.IsTruncated || token === undefined) break;
      }
      return found;
    } catch (error) {
      throw this.fail(error);
    }
  }

  /** Creates the bucket only when HeadBucket says 404. Development and tests only; production
   * buckets are provisioned. Any other failure becomes the fixed-text 503. */
  async ensureBucket(): Promise<void> {
    const config = this.require();
    const client = this.internalClient(config);
    try {
      await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
      return;
    } catch (error) {
      if (
        statusOf(error) !== 404 &&
        nameOf(error) !== 'NoSuchBucket' &&
        nameOf(error) !== 'NotFound'
      ) {
        throw this.fail(error);
      }
    }
    try {
      await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
    } catch (error) {
      const name = nameOf(error);
      if (name === 'BucketAlreadyOwnedByYou') return;
      throw this.fail(error);
    }
  }

  /** Once per process outside production; a failure is not cached. */
  private ensureDevBucket(): Promise<void> {
    if (!this.devBucket) return Promise.resolve();
    this.bucketReady ??= this.ensureBucket().catch((error: unknown) => {
      this.bucketReady = undefined;
      throw error;
    });
    return this.bucketReady;
  }

  /** The fixed-text 503; logs only the error type and HTTP status, never a message or URL. */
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
