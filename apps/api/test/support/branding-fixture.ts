// Shared helpers of the logo / icon-set tests (S23-01b); they need the Compose MinIO.
import type { BrandingStorage } from '../../src/platform/storage/branding-storage.js';
import type { ApiConfig } from '../../src/platform/config/config.module.js';
import sharp from 'sharp';

/** A solid-colour image of the given size and format (no network, no real photos). */
export async function realImage(
  width: number,
  height: number,
  rgb: [number, number, number],
  format: 'png' | 'jpeg' | 'webp' = 'png',
): Promise<Buffer> {
  const [r, g, b] = rgb;
  const image = sharp({ create: { width, height, channels: 3, background: { r, g, b } } });
  return image[format]().toBuffer();
}

/** Writes bytes straight to an object key (what a signed form post, or a stray writer, would do). */
export async function putObject(
  config: ApiConfig,
  storage: BrandingStorage,
  key: string,
  bytes: Uint8Array,
): Promise<void> {
  const { PutObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
  const s = config.storage!;
  const client = new S3Client({
    endpoint: s.endpoint,
    region: s.region,
    forcePathStyle: true,
    credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey() },
  });
  await storage.ensureBucket();
  await client.send(new PutObjectCommand({ Bucket: s.bucket, Key: key, Body: bytes }));
}

/** Removes any object key (the app's own delete refuses keys of an unknown shape). */
export async function removeObject(config: ApiConfig, key: string): Promise<void> {
  const { DeleteObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
  const s = config.storage!;
  const client = new S3Client({
    endpoint: s.endpoint,
    region: s.region,
    forcePathStyle: true,
    credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey() },
  });
  await client.send(new DeleteObjectCommand({ Bucket: s.bucket, Key: key }));
}

/** Writes bytes to a fresh upload key of the tenant and returns the key. */
export async function putUploadObject(
  config: ApiConfig,
  storage: BrandingStorage,
  tenantId: string,
  bytes: Uint8Array,
): Promise<string> {
  const key = storage.newUploadKey(tenantId);
  await putObject(config, storage, key, bytes);
  return key;
}

/** Sorted keys of every branding object of the tenant. */
export async function keys(storage: BrandingStorage, tenantId: string): Promise<string[]> {
  return (await storage.listBranding(tenantId)).map((entry) => entry.key).sort();
}

/** A moment after every object written so far: `sweep(tid, OLD())` treats them all as old. */
export const OLD = (): Date => new Date(Date.now() + 60_000);
