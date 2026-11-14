// Clinical photo storage (S3-12g, US-CUS-09/10, invariant 7): server-chosen keys under
// tenants/<t>/clinical/<c>/, presigned POST policy, bounded reads, inline read URLs. Signing is
// offline; the round trip uses the Compose MinIO bucket spamkt-test of the tools service.
import { beforeAll, describe, expect, it } from 'vitest';
import type { ApiConfig, Env } from '../../src/platform/config/config.module.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { parseStorageConfig } from '../../src/platform/config/storage.js';
import {
  CLINICAL_MAX_BYTES,
  CLINICAL_READ_EXPIRY_SECONDS,
  ClinicalKeyError,
  ClinicalStorage,
  ClinicalUploadTooLargeError,
} from '../../src/platform/storage/clinical-storage.js';

const A = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const B = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const C = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d';
const D = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e';
const OBJ = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5f';
const SECRET = 'inline-secret-value';
const dev: Env = {
  STORAGE_ENDPOINT: 'http://minio:9000',
  STORAGE_PUBLIC_ENDPOINT: 'http://127.0.0.1:58343',
  STORAGE_BUCKET: 'spamkt-dev',
  STORAGE_ACCESS_KEY_ID: 'spamkt-dev',
  STORAGE_SECRET_ACCESS_KEY: SECRET,
};
function storageFor(env: Env, nodeEnv = 'development', logger?: unknown): ClinicalStorage {
  const parsed = parseStorageConfig(env, 'development', true);
  if (!parsed.ok) throw new Error('bad test config');
  return new ClinicalStorage({ storage: parsed.value, nodeEnv } as ApiConfig, logger as never);
}

describe('clinical keys', () => {
  const storage = storageFor(dev);

  it('builds upload and photo keys under tenants/<t>/clinical/<c>/', () => {
    expect(storage.uploadKey(A.toUpperCase(), C, OBJ)).toBe(
      `tenants/${A}/clinical/${C}/incoming/${OBJ}`,
    );
    expect(storage.photoKey(A, C, OBJ, 'image/jpeg')).toBe(`tenants/${A}/clinical/${C}/${OBJ}.jpg`);
    expect(storage.photoKey(A, C, OBJ, 'image/png')).toMatch(/\.png$/);
    expect(storage.photoKey(A, C, OBJ, 'image/heic')).toMatch(/\.heic$/);
    expect(() => storage.photoKey(A, C, OBJ, 'image/gif' as 'image/png')).toThrow(ClinicalKeyError);
    for (const id of ['', '../x', `${A}/..`, 'a'.repeat(36)]) {
      expect(() => storage.uploadKey(id, C, OBJ), id).toThrow(ClinicalKeyError);
      expect(() => storage.uploadKey(A, id, OBJ), id).toThrow(ClinicalKeyError);
      expect(() => storage.uploadKey(A, C, id), id).toThrow(ClinicalKeyError);
    }
  });

  it('rejects keys of another tenant or customer, traversal, upper case and odd suffixes', async () => {
    const upload = `tenants/${A}/clinical/${C}/incoming/${OBJ}`;
    const photo = `tenants/${A}/clinical/${C}/${OBJ}.jpg`;
    expect(() => storage.assertUploadKey(A, C, upload)).not.toThrow();
    expect(() => storage.assertPhotoKey(A, C, photo)).not.toThrow();
    const badUploads = [
      `tenants/${B}/clinical/${C}/incoming/${OBJ}`,
      `tenants/${A}/clinical/${D}/incoming/${OBJ}`,
      `tenants/${A}/clinical/${C}/incoming/../${OBJ}`,
      `tenants/${A}/clinical/${C}/incoming/${OBJ.toUpperCase()}`,
      `tenants/${A}/clinical/${C}/incoming/${OBJ}.jpg`,
      `tenants/${A}/clinical/${C}/incoming/${OBJ}\n`,
      photo,
      '',
    ];
    for (const key of badUploads)
      expect(() => storage.assertUploadKey(A, C, key), key).toThrow(ClinicalKeyError);
    const badPhotos = [
      `tenants/${B}/clinical/${C}/${OBJ}.jpg`,
      `tenants/${A}/clinical/${D}/${OBJ}.jpg`,
      `tenants/${A}/clinical/${C}/../${OBJ}.jpg`,
      `tenants/${A}/clinical/${C}/${OBJ.toUpperCase()}.jpg`,
      `tenants/${A}/clinical/${C}/${OBJ}.JPG`,
      `tenants/${A}/clinical/${C}/${OBJ}.gif`,
      `tenants/${A}/clinical/${C}/${OBJ}.jpg.html`,
      `tenants/${A}/clinical/${C}/${OBJ}`,
      upload,
    ];
    for (const key of badPhotos) {
      expect(() => storage.assertPhotoKey(A, C, key), key).toThrow(ClinicalKeyError);
      // createReadUrl takes any customer of the caller's tenant (the key comes from the photo row).
      if (!key.includes(D))
        await expect(storage.createReadUrl(A, key, 'image/jpeg'), key).rejects.toBeInstanceOf(
          ClinicalKeyError,
        );
    }
    // deleteObject takes any customer of the caller's tenant, but only the two key shapes.
    for (const key of [
      `tenants/${B}/clinical/${C}/${OBJ}.jpg`,
      `tenants/${A}/clinical/${C}/../${OBJ}.jpg`,
      `tenants/${A}/clinical/${C.toUpperCase()}/${OBJ}.jpg`,
      `tenants/${A}/clinical/${C}/${OBJ}.gif`,
      `tenants/${A}/clinical/${C}/incoming/${OBJ}.jpg`,
      `tenants/${A}/branding/${OBJ}`,
      '',
    ])
      await expect(storage.deleteObject(A, key), key).rejects.toBeInstanceOf(ClinicalKeyError);
    await expect(storage.createReadUrl(A, photo, 'image/png')).rejects.toBeInstanceOf(
      ClinicalKeyError,
    );
  });

  it('signs an inline read URL of at most 300 s with the forced content type', async () => {
    const url = new URL(
      await storage.createReadUrl(A, `tenants/${A}/clinical/${C}/${OBJ}.heic`, 'image/heic'),
    );
    expect(url.origin).toBe('http://127.0.0.1:58343');
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(300);
    expect(CLINICAL_READ_EXPIRY_SECONDS).toBeLessThanOrEqual(300);
    expect(url.searchParams.get('response-content-type')).toBe('image/heic');
    expect(url.searchParams.get('response-content-disposition')).toBe('inline');
    expect(url.href).not.toContain(SECRET);
  });

  // S3-18g; US-CUS-09; invariant 7 (no durable browser copy of a skin/health photo), invariant 10
  // (offline signing with the fake configuration, storage is never contacted).
  it('signs a read URL that forbids browser caching', async () => {
    const url = new URL(
      await storage.createReadUrl(A, `tenants/${A}/clinical/${C}/${OBJ}.jpg`, 'image/jpeg'),
    );
    expect(url.searchParams.get('response-cache-control')).toBe('private, no-store, max-age=0');
    expect(url.searchParams.get('response-content-type')).toBe('image/jpeg');
    expect(url.searchParams.get('response-content-disposition')).toBe('inline');
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(300);
  });

  it('constrains one server-chosen key, the exact type, 1..15 MiB and 300 s', async () => {
    const send = () => Promise.resolve({});
    const s = storageFor(dev, 'production');
    (s as unknown as { internal: unknown }).internal = { send };
    const before = Date.now();
    const upload = await s.createUpload(A, C, 'image/heic');
    expect(upload.fields.key).toBe(`tenants/${A}/clinical/${C}/incoming/${upload.uploadId}`);
    expect(upload.fields['Content-Type']).toBe('image/heic');
    const policy = JSON.parse(Buffer.from(upload.fields.Policy ?? '', 'base64').toString()) as {
      expiration: string;
      conditions: unknown[];
    };
    expect(policy.conditions).toContainEqual(['content-length-range', 1, 15_728_640]);
    expect(CLINICAL_MAX_BYTES).toBe(15_728_640);
    expect(policy.conditions).toContainEqual({ 'Content-Type': 'image/heic' });
    expect(Date.parse(policy.expiration) - before).toBeLessThanOrEqual(301_000);
    expect(upload.expiresAt.getTime() - before).toBeLessThanOrEqual(301_000);
    await expect(s.createUpload(A, C, 'text/html' as 'image/png')).rejects.toBeInstanceOf(
      ClinicalKeyError,
    );
  });
});

describe('clinical storage failures (stubbed client)', () => {
  const failing = (status: number) =>
    Object.assign(new Error('secret-host X-Amz-Signature=abc'), {
      name: status === 404 ? 'NotFound' : 'Boom',
      $metadata: { httpStatusCode: status },
    });
  const build = (send: (command: unknown) => Promise<unknown>) => {
    const lines: unknown[] = [];
    const s = storageFor(dev, 'production', { warn: (...a: unknown[]) => lines.push(a) });
    (s as unknown as { internal: unknown }).internal = { send };
    return { s, lines };
  };
  const name = (c: unknown) => (c as object).constructor.name;
  const body = (chunks: Uint8Array[]) => ({
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  });

  it('refuses an upload over the cap by HEAD size or by streamed bytes', async () => {
    const big = build((c) =>
      Promise.resolve(
        name(c) === 'HeadObjectCommand' ? { ContentLength: CLINICAL_MAX_BYTES + 1 } : {},
      ),
    );
    await expect(big.s.readUpload(A, C, OBJ)).rejects.toBeInstanceOf(ClinicalUploadTooLargeError);
    const lying = build((c) =>
      Promise.resolve(
        name(c) === 'HeadObjectCommand'
          ? { ContentLength: 10 }
          : { Body: body([new Uint8Array(CLINICAL_MAX_BYTES), new Uint8Array(1)]) },
      ),
    );
    await expect(lying.s.readUpload(A, C, OBJ)).rejects.toBeInstanceOf(ClinicalUploadTooLargeError);
  });

  it('maps store failures to the fixed 503 without leaking the SDK message', async () => {
    const { s, lines } = build(() => Promise.reject(failing(500)));
    for (const call of [
      () => s.readUpload(A, C, OBJ),
      () => s.putPhoto(A, C, OBJ, 'image/jpeg', new Uint8Array([1])),
      () => s.deleteObject(A, `tenants/${A}/clinical/${C}/${OBJ}.jpg`),
    ]) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toMatchObject({ code: 'STORAGE_UNAVAILABLE', status: 503 });
    }
    expect(JSON.stringify(lines)).not.toContain('secret-host');
    expect(JSON.stringify(lines)).not.toContain(OBJ);
    const missing = build(() => Promise.reject(failing(404)));
    await expect(missing.s.readUpload(A, C, OBJ)).resolves.toBeUndefined();
    await expect(
      missing.s.deleteObject(A, `tenants/${A}/clinical/${C}/incoming/${OBJ}`),
    ).resolves.toBeUndefined();
  });

  it('answers a stable 503 when storage is not configured', async () => {
    const off = new ClinicalStorage({} as ApiConfig);
    expect(off.available).toBe(false);
    await expect(off.createUpload(A, C, 'image/png')).rejects.toMatchObject({ status: 503 });
    await expect(off.readUpload(A, C, OBJ)).rejects.toMatchObject({ status: 503 });
  });
});

describe('MinIO round trip (Compose, bucket spamkt-test)', () => {
  let storage: ClinicalStorage;
  beforeAll(async () => {
    const config = loadApiConfig(
      { ...process.env, NODE_ENV: 'test' },
      { scrubSecrets: false },
    ).storage;
    if (!config || config.bucket !== 'spamkt-test')
      throw new Error('clinical storage tests require tools storage bucket spamkt-test');
    // Signed against the internal endpoint so the test container can reach it.
    storage = new ClinicalStorage({
      storage: { ...config, publicEndpoint: config.endpoint },
      nodeEnv: 'test',
    } as ApiConfig);
    await storage.ensureBucket();
  });
  const form = (fields: Readonly<Record<string, string>>, file: Uint8Array) => {
    const data = new FormData();
    for (const [n, v] of Object.entries(fields)) data.append(n, v);
    data.append('file', new Blob([Buffer.from(file)]), 'photo.jpg');
    return data;
  };

  it('uploads within the policy, reads the exact bytes and rejects violations', async () => {
    const upload = await storage.createUpload(A, C, 'image/jpeg');
    expect(await storage.readUpload(A, C, upload.uploadId)).toBeUndefined();
    const bytes = Uint8Array.from({ length: 4096 }, (_, i) => i % 251);
    const ok = await fetch(upload.url, { method: 'POST', body: form(upload.fields, bytes) });
    expect(ok.status).toBe(204);
    expect(await storage.readUpload(A, C, upload.uploadId)).toEqual(bytes);

    const other = await storage.createUpload(A, C, 'image/jpeg');
    const wrongType = await fetch(other.url, {
      method: 'POST',
      body: form({ ...other.fields, 'Content-Type': 'image/png' }, bytes),
    });
    expect(wrongType.status).toBe(403);
    const big = await fetch(other.url, {
      method: 'POST',
      body: form(other.fields, new Uint8Array(CLINICAL_MAX_BYTES + 1)),
    });
    expect(big.status).toBe(400); // EntityTooLarge
    expect(await storage.readUpload(A, C, other.uploadId)).toBeUndefined();

    const key = await storage.putPhoto(A, C, OBJ, 'image/jpeg', bytes);
    expect(key).toBe(`tenants/${A}/clinical/${C}/${OBJ}.jpg`);
    const readUrl = await storage.createReadUrl(A, key, 'image/jpeg');
    const read = await fetch(readUrl);
    expect(read.status).toBe(200);
    expect(read.headers.get('content-type')).toBe('image/jpeg');
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(bytes);
    expect((await fetch(readUrl.split('?')[0] ?? '')).status).toBe(403); // private bucket

    const uploadKey = storage.uploadKey(A, C, upload.uploadId);
    for (const k of [key, key, uploadKey, uploadKey])
      await expect(storage.deleteObject(A, k)).resolves.toBeUndefined();
    expect((await fetch(readUrl)).status).toBe(404);
    expect(await storage.readUpload(A, C, upload.uploadId)).toBeUndefined();
  });
});
