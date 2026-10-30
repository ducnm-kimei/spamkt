// Branding object storage (S1-12e): config validation, tenant-prefixed keys, the presigned POST
// policy and short-lived reads. Signing is offline; the round trip uses the Compose MinIO
// (STORAGE_* of the tools service, own bucket) and nothing external.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import type { ApiConfig, Env } from '../../src/platform/config/config.module.js';
import { loadApiConfig, ConfigError } from '../../src/platform/config/config.module.js';
import { parseStorageConfig } from '../../src/platform/config/storage.js';
import {
  BrandingKeyError,
  BrandingStorage,
  LOGO_MAX_BYTES,
  READ_EXPIRY_SECONDS,
  UPLOAD_EXPIRY_SECONDS,
} from '../../src/platform/storage/branding-storage.js';

const dir = mkdtempSync(join(tmpdir(), 'spamkt-storage-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const secretFile = join(dir, 'secret');
writeFileSync(secretFile, 'file-secret-value\n', { mode: 0o600 });

const SECRET = 'inline-secret-value';
const dev: Env = {
  STORAGE_ENDPOINT: 'http://minio:9000',
  STORAGE_PUBLIC_ENDPOINT: 'http://127.0.0.1:58343',
  STORAGE_BUCKET: 'spamkt-dev',
  STORAGE_ACCESS_KEY_ID: 'spamkt-dev',
  STORAGE_SECRET_ACCESS_KEY: SECRET,
};
const prod: Env = {
  ...dev,
  STORAGE_PUBLIC_ENDPOINT: 'https://files.spa-co.shop',
  STORAGE_SECRET_ACCESS_KEY: undefined,
  STORAGE_SECRET_ACCESS_KEY_FILE: secretFile,
};

function storageFor(env: Env): BrandingStorage {
  const parsed = parseStorageConfig(env, 'development', true);
  if (!parsed.ok) throw new Error('bad test config');
  return new BrandingStorage({ storage: parsed.value } as ApiConfig);
}

const A = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const B = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const OBJECT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d';

describe('storage configuration', () => {
  it('is absent when nothing is set, and for the worker', () => {
    expect(parseStorageConfig({}, 'production', true)).toEqual({ ok: true, value: undefined });
    expect(parseStorageConfig(dev, 'development', false)).toEqual({ ok: true, value: undefined });
  });

  it('parses a full development set with the default region and a hidden secret', () => {
    const parsed = parseStorageConfig(dev, 'development', true);
    if (!parsed.ok || parsed.value === undefined) throw new Error('expected a config');
    expect(parsed.value).toMatchObject({ bucket: 'spamkt-dev', region: 'us-east-1' });
    expect(parsed.value.secretAccessKey()).toBe(SECRET);
    expect(`${JSON.stringify(parsed.value)} ${inspect(parsed.value)}`).not.toContain(SECRET);
  });

  it('lists every missing variable when only some are set', () => {
    const parsed = parseStorageConfig({ STORAGE_BUCKET: 'spamkt-dev' }, 'development', true);
    expect(parsed).toMatchObject({ ok: false });
    if (parsed.ok) return;
    expect(parsed.missing).toEqual([
      'STORAGE_ENDPOINT',
      'STORAGE_PUBLIC_ENDPOINT',
      'STORAGE_ACCESS_KEY_ID',
      'STORAGE_SECRET_ACCESS_KEY_FILE',
    ]);
  });

  it('reads the production secret from a file and refuses inline or http public endpoints', () => {
    const ok = parseStorageConfig(prod, 'production', true);
    expect(ok.ok && ok.value?.secretAccessKey()).toBe('file-secret-value');
    for (const [env, name] of [
      [{ ...prod, STORAGE_SECRET_ACCESS_KEY: SECRET }, 'STORAGE_SECRET_ACCESS_KEY'],
      [{ ...prod, STORAGE_PUBLIC_ENDPOINT: 'http://files.spa-co.shop' }, 'STORAGE_PUBLIC_ENDPOINT'],
      [{ ...prod, STORAGE_ENDPOINT: 'https://u:p@minio:9000' }, 'STORAGE_ENDPOINT'],
      [{ ...prod, STORAGE_ENDPOINT: 'http://minio:9000/bucket' }, 'STORAGE_ENDPOINT'],
      [{ ...prod, STORAGE_BUCKET: 'Bad_Bucket' }, 'STORAGE_BUCKET'],
      [
        { ...prod, STORAGE_SECRET_ACCESS_KEY_FILE: join(dir, 'absent') },
        'STORAGE_SECRET_ACCESS_KEY_FILE',
      ],
    ] as const) {
      const parsed = parseStorageConfig(env, 'production', true);
      expect(parsed.ok ? [] : parsed.invalid).toEqual([name]);
    }
  });

  it('reports bad variables through loadApiConfig without leaking values', () => {
    const base: Env = { NODE_ENV: 'development', DB_PASSWORD: 'db-dev' };
    expect(loadApiConfig({ ...base, ...dev }, { scrubSecrets: false }).storage?.bucket).toBe(
      'spamkt-dev',
    );
    expect(loadApiConfig(base, { scrubSecrets: false }).storage).toBeUndefined();
    const env = { ...base, ...dev, STORAGE_ENDPOINT: 'ftp://secret-host' };
    expect(() => loadApiConfig(env, { scrubSecrets: false })).toThrow(ConfigError);
    try {
      loadApiConfig(env, { scrubSecrets: false });
    } catch (error) {
      expect((error as Error).message).toContain('STORAGE_ENDPOINT');
      expect((error as Error).message).not.toContain('secret-host');
    }
  });
});

describe('branding keys', () => {
  const storage = storageFor(dev);

  it('builds keys under the tenant branding prefix', () => {
    const key = storage.newLogoKey(A.toUpperCase());
    expect(key).toMatch(new RegExp(`^tenants/${A}/branding/[0-9a-f-]{36}$`));
    expect(storage.newLogoKey(A)).not.toBe(key);
    expect(() => storage.assertLogoKey(A, key)).not.toThrow();
  });

  it('rejects keys outside the caller tenant prefix or of another shape', async () => {
    const bad = [
      `tenants/${B}/branding/${OBJECT}`,
      `tenants/${A}/branding/../${B}/branding/${OBJECT}`,
      `tenants/${A}/branding/${OBJECT}/x`,
      `tenants/${A}/branding/${OBJECT}.png`,
      `tenants/${A}/other/${OBJECT}`,
      `/tenants/${A}/branding/${OBJECT}`,
      `tenants/${A}/branding/%2e%2e`,
      `tenants/${A}/branding/${OBJECT}\n`,
      `tenants/${A}/branding/`,
      '',
    ];
    for (const key of bad) {
      expect(() => storage.assertLogoKey(A, key), key).toThrow(BrandingKeyError);
      await expect(storage.createReadUrl(A, key)).rejects.toBeInstanceOf(BrandingKeyError);
      await expect(storage.headLogo(A, key)).rejects.toBeInstanceOf(BrandingKeyError);
    }
  });
});

describe('presigned upload and read URLs', () => {
  const storage = storageFor(dev);

  it('constrains one server-chosen key, the content type, the size and the lifetime', async () => {
    const before = Date.now();
    const upload = await storage.createLogoUpload(A, 'image/png');
    expect(upload.url).toBe('http://127.0.0.1:58343/spamkt-dev');
    expect(upload.key).toMatch(new RegExp(`^tenants/${A}/branding/`));
    expect(upload.fields.key).toBe(upload.key);
    expect(upload.fields['Content-Type']).toBe('image/png');
    expect(upload.expiresAt.getTime() - before).toBeGreaterThanOrEqual(
      UPLOAD_EXPIRY_SECONDS * 1000 - 50,
    );
    const policy = JSON.parse(Buffer.from(upload.fields.Policy ?? '', 'base64').toString()) as {
      expiration: string;
      conditions: unknown[];
    };
    expect(policy.conditions).toContainEqual(['content-length-range', 1, LOGO_MAX_BYTES]);
    expect(policy.conditions).toContainEqual({ key: upload.key });
    expect(policy.conditions).toContainEqual({ 'Content-Type': 'image/png' });
    expect(policy.conditions).toContainEqual({ bucket: 'spamkt-dev' });
    const lifetime = Date.parse(policy.expiration) - before;
    expect(lifetime).toBeLessThanOrEqual(UPLOAD_EXPIRY_SECONDS * 1000 + 1000);
    expect(lifetime).toBeGreaterThan(0);
    expect(JSON.stringify(upload)).not.toContain(SECRET);
  });

  it('refuses unsupported content types', async () => {
    await expect(
      storage.createLogoUpload(A, 'image/svg+xml' as 'image/png'),
    ).rejects.toBeInstanceOf(BrandingKeyError);
  });

  it('signs short-lived read URLs against the public endpoint', async () => {
    const url = new URL(await storage.createReadUrl(A, `tenants/${A}/branding/${OBJECT}`));
    expect(url.origin).toBe('http://127.0.0.1:58343');
    expect(url.pathname).toBe(`/spamkt-dev/tenants/${A}/branding/${OBJECT}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe(String(READ_EXPIRY_SECONDS));
    expect(url.href).not.toContain(SECRET);
  });

  it('answers a stable 503 when storage is not configured', async () => {
    const off = new BrandingStorage({} as ApiConfig);
    expect(off.available).toBe(false);
    for (const call of [
      () => off.createLogoUpload(A, 'image/png'),
      () => off.createReadUrl(A, `tenants/${A}/branding/${OBJECT}`),
      () => off.headLogo(A, `tenants/${A}/branding/${OBJECT}`),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE', status: 503 });
    }
  });
});

// The tools service passes STORAGE_* for the Compose MinIO (own bucket); the signing endpoint is
// the internal one so the test can reach it.
const live = process.env.STORAGE_ENDPOINT === undefined ? describe.skip : describe;
live('MinIO round trip (Compose)', () => {
  const env: Env = {
    STORAGE_ENDPOINT: process.env.STORAGE_ENDPOINT,
    STORAGE_PUBLIC_ENDPOINT: process.env.STORAGE_ENDPOINT,
    STORAGE_BUCKET: process.env.STORAGE_BUCKET,
    STORAGE_ACCESS_KEY_ID: process.env.STORAGE_ACCESS_KEY_ID,
    STORAGE_SECRET_ACCESS_KEY: process.env.STORAGE_SECRET_ACCESS_KEY,
  };
  const storage = storageFor(env);
  const form = (fields: Readonly<Record<string, string>>, size: number) => {
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    body.append('file', new Blob([Buffer.alloc(size, 1)]), 'logo.png');
    return body;
  };

  it('uploads within the policy, reads back privately and rejects violations', async () => {
    await storage.ensureBucket();
    const upload = await storage.createLogoUpload(A, 'image/png');
    expect(await storage.headLogo(A, upload.key)).toBeUndefined();

    const ok = await fetch(upload.url, { method: 'POST', body: form(upload.fields, 2048) });
    expect(ok.status).toBe(204);
    expect(await storage.headLogo(A, upload.key)).toEqual({ size: 2048, contentType: 'image/png' });

    const readUrl = await storage.createReadUrl(A, upload.key);
    const read = await fetch(readUrl);
    expect(read.status).toBe(200);
    expect((await read.arrayBuffer()).byteLength).toBe(2048);
    expect((await fetch(readUrl.split('?')[0] ?? '')).status).toBe(403); // private: unsigned denied

    const second = await storage.createLogoUpload(A, 'image/png');
    const big = await fetch(second.url, {
      method: 'POST',
      body: form(second.fields, LOGO_MAX_BYTES + 1),
    });
    expect(big.status).toBe(400); // EntityTooLarge
    const wrongType = await fetch(second.url, {
      method: 'POST',
      body: form({ ...second.fields, 'Content-Type': 'text/html' }, 10),
    });
    expect(wrongType.status).toBe(403);
    const otherKey = await fetch(second.url, {
      method: 'POST',
      body: form({ ...second.fields, key: `tenants/${B}/branding/${OBJECT}` }, 10),
    });
    expect(otherKey.status).toBe(403);
    expect(await storage.headLogo(A, second.key)).toBeUndefined();
  });
});
