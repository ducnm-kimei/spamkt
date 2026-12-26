import {
  CreateBucketCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ApiStorageConfig } from '../config/config.module.js';

export const MEDIA_READ_EXPIRY_SECONDS = 300;
export const AVATAR_KINDS = ['user', 'group'] as const;
export type AvatarKind = (typeof AVATAR_KINDS)[number];

export class MediaStorageError extends Error {
  constructor(
    readonly code: 'invalid_key' | 'storage_failed',
    /** getObject only: the store answered that there is no such object (not a transient error). */
    readonly missing = false,
  ) {
    super(code === 'invalid_key' ? 'invalid media object key' : 'media storage failed');
    this.name = 'MediaStorageError';
  }
}
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const uuid = (id: string) => {
  const lower = id.toLowerCase();
  if (lower.length !== 36 || !new RegExp(`^${UUID}$`, 'u').test(lower))
    throw new MediaStorageError('invalid_key');
  return lower;
};

const AVATAR_EXTERNAL_ID = /^[0-9A-Za-z_-]{1,64}$/u;
const AVATAR_HASH = /^[0-9a-f]{32}$/u;

export class MediaStorage {
  private signer: S3Client | undefined;
  private internal: S3Client | undefined;
  private bucketReady: Promise<void> | undefined;
  constructor(
    private readonly config: ApiStorageConfig,
    private readonly nodeEnv: string,
  ) {}

  mediaKey(
    tenantId: string,
    messageSentAt: string,
    messageId: string,
    attachmentId: string,
    suffix?: 'thumb.webp',
  ): string {
    const date = new Date(Date.parse(messageSentAt));
    const year = date.getUTCFullYear();
    if (!Number.isFinite(date.getTime()) || year < 0 || year > 9999)
      throw new MediaStorageError('invalid_key');
    return `tenants/${uuid(tenantId)}/media/${String(year).padStart(4, '0')}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${uuid(messageId)}/${uuid(attachmentId)}${suffix ? '.thumb.webp' : ''}`;
  }

  assertMediaKey(tenantId: string, key: string): void {
    const pattern = `^tenants/${uuid(tenantId)}/media/[0-9]{4}/(0[1-9]|1[0-2])/${UUID}/${UUID}(\\.thumb\\.webp)?$`;
    if (key.includes('..') || new RegExp(pattern, 'u').exec(key)?.[0] !== key)
      throw new MediaStorageError('invalid_key');
  }

  avatarKey(
    tenantId: string,
    channelAccountId: string,
    kind: AvatarKind,
    externalId: string,
    hash: string,
  ): string {
    const t = uuid(tenantId);
    const a = uuid(channelAccountId);
    if (!AVATAR_KINDS.some((k) => k === kind)) throw new MediaStorageError('invalid_key');
    if (!AVATAR_EXTERNAL_ID.test(externalId) || !AVATAR_HASH.test(hash))
      throw new MediaStorageError('invalid_key');
    return `tenants/${t}/avatars/${a}/${kind}/${externalId}/${hash}.webp`;
  }

  assertAvatarKey(tenantId: string, key: string): void {
    const pattern = `^tenants/${uuid(tenantId)}/avatars/${UUID}/(user|group)/[0-9A-Za-z_-]{1,64}/[0-9a-f]{32}\\.webp$`;
    if (key.includes('..') || new RegExp(pattern, 'u').exec(key)?.[0] !== key)
      throw new MediaStorageError('invalid_key');
  }

  /** US-CMP-26: one shared object per campaign image; every recipient's attachment points at it. */
  campaignImageKey(tenantId: string, branchId: string, imageId: string): string {
    return `tenants/${uuid(tenantId)}/campaign/${uuid(branchId)}/${uuid(imageId)}`;
  }

  private assertCampaignKey(tenantId: string, key: string): void {
    const pattern = `^tenants/${uuid(tenantId)}/campaign/${UUID}/${UUID}$`;
    if (new RegExp(pattern, 'u').exec(key)?.[0] !== key) throw new MediaStorageError('invalid_key');
  }

  /** A message attachment's object: its own media key, or a campaign image. */
  private assertAttachmentKey(tenantId: string, key: string): void {
    if (key.startsWith(`tenants/${uuid(tenantId)}/campaign/`))
      this.assertCampaignKey(tenantId, key);
    else this.assertMediaKey(tenantId, key);
  }

  private assertKey(tenantId: string, key: string): void {
    if (key.startsWith(`tenants/${uuid(tenantId)}/avatars/`)) this.assertAvatarKey(tenantId, key);
    else this.assertAttachmentKey(tenantId, key);
  }

  async putObject(
    tenantId: string,
    key: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<void> {
    this.assertKey(tenantId, key);
    try {
      await this.ensureDevBucket();
      await this.client().send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          Body: bytes,
          ContentLength: bytes.byteLength,
          ContentType: contentType,
        }),
      );
    } catch {
      throw new MediaStorageError('storage_failed');
    }
  }

  /** Reads one stored media object (outbound image staging): bounded by the 50 MiB media cap. */
  async getObject(tenantId: string, key: string): Promise<Uint8Array> {
    this.assertAttachmentKey(tenantId, key);
    try {
      const out = await this.client().send(
        new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
      );
      if (out.Body === undefined) throw new MediaStorageError('storage_failed');
      if (out.ContentLength !== undefined && out.ContentLength > 50 * 1024 * 1024)
        throw new MediaStorageError('storage_failed');
      const bytes = await out.Body.transformToByteArray();
      if (bytes.byteLength > 50 * 1024 * 1024) throw new MediaStorageError('storage_failed');
      return bytes;
    } catch (error) {
      if (error instanceof MediaStorageError) throw error;
      const name = (error as { name?: unknown } | null)?.name;
      throw new MediaStorageError('storage_failed', name === 'NoSuchKey');
    }
  }

  async deleteObject(tenantId: string, key: string): Promise<void> {
    this.assertKey(tenantId, key);
    try {
      await this.client().send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }));
    } catch {
      throw new MediaStorageError('storage_failed');
    }
  }

  async createReadUrl(tenantId: string, key: string, mimeType: string): Promise<string> {
    this.assertKey(tenantId, key);
    try {
      this.signer ??= new S3Client({
        endpoint: this.config.publicEndpoint,
        region: this.config.region,
        forcePathStyle: true,
        credentials: {
          accessKeyId: this.config.accessKeyId,
          secretAccessKey: this.config.secretAccessKey(),
        },
      });
      return await getSignedUrl(
        this.signer,
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          ResponseContentType: mimeType,
          ResponseContentDisposition: /^(image|video|audio)\//.test(mimeType)
            ? 'inline'
            : 'attachment',
        }),
        { expiresIn: MEDIA_READ_EXPIRY_SECONDS },
      );
    } catch {
      throw new MediaStorageError('storage_failed');
    }
  }

  private client(): S3Client {
    return (this.internal ??= new S3Client({
      endpoint: this.config.endpoint,
      region: this.config.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey(),
      },
    }));
  }

  private ensureDevBucket(): Promise<void> {
    if (this.nodeEnv !== 'development' && this.nodeEnv !== 'test') return Promise.resolve();
    this.bucketReady ??= this.ensureBucket().catch((error: unknown) => {
      this.bucketReady = undefined;
      throw error;
    });
    return this.bucketReady;
  }

  private async ensureBucket(): Promise<void> {
    try {
      await this.client().send(new HeadBucketCommand({ Bucket: this.config.bucket }));
      return;
    } catch (error) {
      const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.$metadata?.httpStatusCode !== 404 && e.name !== 'NoSuchBucket' && e.name !== 'NotFound')
        throw error;
    }
    try {
      await this.client().send(new CreateBucketCommand({ Bucket: this.config.bucket }));
    } catch (error) {
      if ((error as { name?: string }).name !== 'BucketAlreadyOwnedByYou') throw error;
    }
  }
}
