// S23-01a: icon keys and the icon/list/read primitives of BrandingStorage. Offline with a stubbed
// store client; the last block round-trips the Compose MinIO and is skipped without STORAGE_ENDPOINT.
import { describe, expect, it } from 'vitest';
import type { ApiConfig, Env } from '../../src/platform/config/config.module.js';
import { parseStorageConfig } from '../../src/platform/config/storage.js';
import {
  BRAND_ICON_NAMES,
  BrandingKeyError,
  BrandingStorage,
} from '../../src/platform/storage/branding-storage.js';

const dev: Env = {
  STORAGE_ENDPOINT: 'http://minio:9000',
  STORAGE_PUBLIC_ENDPOINT: 'http://127.0.0.1:58343',
  STORAGE_BUCKET: 'spamkt-dev',
  STORAGE_ACCESS_KEY_ID: 'spamkt-dev',
  STORAGE_SECRET_ACCESS_KEY: 'inline-secret-value',
};
const A = '0190a000-0000-7000-8000-00000000000a';
const B = '0190a000-0000-7000-8000-00000000000b';
const V = '0123456789abcdef0123';
const LOGO = `tenants/${A}/branding/0190a000-0000-7000-8000-0000000000c1`;
const UPLOAD = `tenants/${A}/branding/uploads/0190a000-0000-7000-8000-0000000000c2`;

type Command = { constructor: { name: string }; input: Record<string, unknown> };
const failing = (status: number, name = 'Boom') =>
  Object.assign(new Error('secret-host http://x/?X-Amz-Signature=abc'), {
    name,
    $metadata: { httpStatusCode: status },
  });
const build = (send: (command: Command) => Promise<unknown>) => {
  const lines: [unknown, unknown][] = [];
  const sent: Command[] = [];
  const parsed = parseStorageConfig(dev, 'development', true);
  if (!parsed.ok) throw new Error('bad test config');
  // production: no bucket bootstrap commands, only the calls under test reach the stub
  const storage = new BrandingStorage(
    { storage: parsed.value, nodeEnv: 'production' } as ApiConfig,
    { warn: (...a: [unknown, unknown]) => lines.push(a) } as never,
  );
  (storage as unknown as { internal: unknown }).internal = {
    send: (command: Command) => {
      sent.push(command);
      return send(command);
    },
  };
  return { storage, lines, sent };
};
const ok = () => Promise.resolve({});
const files = Object.fromEntries(
  BRAND_ICON_NAMES.map((name) => [name, new Uint8Array([1, 2, 3])]),
) as Record<(typeof BRAND_ICON_NAMES)[number], Uint8Array>;
const kind = (c: Command) => c.constructor.name;

describe('icon keys', () => {
  const { storage, sent } = build(ok);

  it('builds and accepts the key of every icon name', () => {
    expect(storage.iconPrefix(A, V)).toBe(`tenants/${A}/branding/icons/${V}/`);
    for (const name of BRAND_ICON_NAMES) {
      const key = storage.iconKey(A, V, name);
      expect(key).toBe(`tenants/${A}/branding/icons/${V}/${name}.png`);
      expect(() => storage.assertIconKey(A, key)).not.toThrow();
    }
  });

  it('rejects a bad version or name when building', () => {
    expect(() => storage.iconPrefix(A, 'ABCDEF0123456789ABCD')).toThrow(BrandingKeyError);
    expect(() => storage.iconPrefix(A, 'a'.repeat(19))).toThrow(BrandingKeyError);
    expect(() => storage.iconKey(A, V, 'icon-1024' as never)).toThrow(BrandingKeyError);
    expect(() => storage.iconKey('not-a-uuid', V, 'icon-192')).toThrow(BrandingKeyError);
  });

  it.each([
    ['another tenant', `tenants/${B}/branding/icons/${V}/icon-192.png`],
    ['dot dot', `tenants/${A}/branding/icons/../${V}/icon-192.png`],
    ['uppercase version', `tenants/${A}/branding/icons/${V.toUpperCase()}/icon-192.png`],
    ['19 hex version', `tenants/${A}/branding/icons/${'a'.repeat(19)}/icon-192.png`],
    ['21 hex version', `tenants/${A}/branding/icons/${'a'.repeat(21)}/icon-192.png`],
    ['unknown name', `tenants/${A}/branding/icons/${V}/icon-1024.png`],
    ['wrong extension', `tenants/${A}/branding/icons/${V}/icon-192.jpg`],
    ['trailing newline', `tenants/${A}/branding/icons/${V}/icon-192.png\n`],
    ['extra segment', `tenants/${A}/branding/icons/${V}/x/icon-192.png`],
    ['version only', `tenants/${A}/branding/icons/${V}`],
    ['an upload key', UPLOAD],
    ['a logo key', LOGO],
  ])('assertIconKey rejects %s', (_label, key) => {
    expect(() => storage.assertIconKey(A, key)).toThrow(BrandingKeyError);
  });

  it('keeps assertLogoKey and assertUploadKey exact', () => {
    const key = storage.iconKey(A, V, 'icon-192');
    expect(() => storage.assertLogoKey(A, key)).toThrow(BrandingKeyError);
    expect(() => storage.assertUploadKey(A, key)).toThrow(BrandingKeyError);
  });

  it('lets headLogo answer for an icon key but not for a bad key', async () => {
    const h = build(() => Promise.resolve({ ContentLength: 7, ContentType: 'image/png' }));
    await expect(h.storage.headLogo(A, h.storage.iconKey(A, V, 'icon-192'))).resolves.toEqual({
      size: 7,
      contentType: 'image/png',
    });
    await expect(
      h.storage.headLogo(A, `tenants/${B}/branding/icons/${V}/icon-192.png`),
    ).rejects.toThrow(BrandingKeyError);
    expect(h.sent).toHaveLength(1);
  });

  it('deleteIconSet with an invalid version resolves and sends nothing', async () => {
    await expect(storage.deleteIconSet(A, 'zz')).resolves.toBeUndefined();
    expect(sent).toEqual([]);
  });
});

describe('putIconSet', () => {
  it('puts the five icons in order as image/png', async () => {
    const h = build(ok);
    await h.storage.putIconSet(A, V, files);
    expect(h.sent.map(kind)).toEqual(Array(5).fill('PutObjectCommand'));
    expect(h.sent.map((c) => c.input.Key)).toEqual(
      BRAND_ICON_NAMES.map((name) => `tenants/${A}/branding/icons/${V}/${name}.png`),
    );
    expect(h.sent.every((c) => c.input.ContentType === 'image/png')).toBe(true);
  });

  it('removes the whole version and rethrows when the third put fails', async () => {
    let puts = 0;
    const h = build((c) => {
      if (kind(c) === 'PutObjectCommand' && (puts += 1) === 3) return Promise.reject(failing(500));
      return Promise.resolve({});
    });
    await expect(h.storage.putIconSet(A, V, files)).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
      status: 503,
    });
    expect(h.sent.map(kind)).toEqual([
      ...Array(3).fill('PutObjectCommand'),
      ...Array(5).fill('DeleteObjectCommand'),
    ]);
    const prefix = `tenants/${A}/branding/icons/${V}/`;
    expect(h.sent.every((c) => String(c.input.Key).startsWith(prefix))).toBe(true);
    const logged = JSON.stringify(h.lines);
    expect(logged).not.toContain('secret-host');
    expect(logged).not.toContain(prefix);
  });
});

describe('listBranding', () => {
  it('follows the continuation token and skips incomplete entries', async () => {
    const t1 = new Date('2026-12-01T00:00:00Z');
    const t2 = new Date('2026-12-02T00:00:00Z');
    const h = build((c) => {
      const token = c.input.ContinuationToken;
      return Promise.resolve(
        token === undefined
          ? {
              IsTruncated: true,
              NextContinuationToken: 'next',
              Contents: [{ Key: 'tenants/a/1', LastModified: t1 }, { Key: 'tenants/a/nodate' }],
            }
          : { IsTruncated: false, Contents: [{ Key: 'tenants/a/2', LastModified: t2 }, {}] },
      );
    });
    await expect(h.storage.listBranding(A)).resolves.toEqual([
      { key: 'tenants/a/1', lastModified: t1 },
      { key: 'tenants/a/2', lastModified: t2 },
    ]);
    expect(h.sent.map((c) => c.input.Prefix)).toEqual(Array(2).fill(`tenants/${A}/branding/`));
    expect(h.sent.map((c) => c.input.ContinuationToken)).toEqual([undefined, 'next']);
  });

  it('turns a store failure into the fixed 503', async () => {
    const h = build(() => Promise.reject(failing(500)));
    await expect(h.storage.listBranding(A)).rejects.toMatchObject({ status: 503 });
  });
});

describe('readLogoBytes', () => {
  const body = (...chunks: number[][]) => ({
    Body: (async function* () {
      for (const chunk of chunks) yield Uint8Array.from(chunk);
    })(),
  });

  it('returns the bytes, too_large past the cap, undefined on 404', async () => {
    const good = build(() => Promise.resolve(body([1, 2], [3])));
    await expect(good.storage.readLogoBytes(A, LOGO)).resolves.toEqual(Buffer.from([1, 2, 3]));
    const big = build(() => Promise.resolve(body([1, 2], [3, 4])));
    await expect(big.storage.readLogoBytes(A, LOGO, 3)).resolves.toBe('too_large');
    const gone = build(() => Promise.reject(failing(404, 'NoSuchKey')));
    await expect(gone.storage.readLogoBytes(A, LOGO)).resolves.toBeUndefined();
  });

  it('accepts a logo key only', async () => {
    const h = build(() => Promise.resolve(body([1])));
    await expect(h.storage.readLogoBytes(A, UPLOAD)).rejects.toThrow(BrandingKeyError);
    await expect(h.storage.readLogoBytes(A, h.storage.iconKey(A, V, 'icon-192'))).rejects.toThrow(
      BrandingKeyError,
    );
    expect(h.sent).toEqual([]);
  });
});

const live = process.env.STORAGE_ENDPOINT === undefined ? describe.skip : describe;
live('icons against the real store', () => {
  it('puts a set, lists exactly its five keys, deletes it, and never lists another tenant', async () => {
    const { config } = await import('../support/session-http.js');
    const storage = new BrandingStorage(config);
    const tenant = '0190a000-0000-7000-8000-0000000000d1';
    const other = '0190a000-0000-7000-8000-0000000000d2';
    const version = 'abcdef0123456789abcd';
    await storage.putIconSet(other, version, files);
    await storage.putIconSet(tenant, version, files);
    const keys = (await storage.listBranding(tenant)).map((e) => e.key).sort();
    expect(keys).toEqual(BRAND_ICON_NAMES.map((n) => storage.iconKey(tenant, version, n)).sort());
    await storage.deleteIconSet(tenant, version);
    expect(await storage.listBranding(tenant)).toEqual([]);
    expect(await storage.listBranding(other)).toHaveLength(5);
    await storage.deleteIconSet(other, version);
  });
});

describe('readIconBytes', () => {
  const body = (...chunks: number[][]) => ({
    Body: (async function* () {
      for (const chunk of chunks) yield Uint8Array.from(chunk);
    })(),
  });

  it('returns the bytes of the key of that tenant, version and name', async () => {
    const h = build(() => Promise.resolve(body([1, 2], [3])));
    await expect(h.storage.readIconBytes(A, V, 'icon-192')).resolves.toEqual(
      Buffer.from([1, 2, 3]),
    );
    expect(h.sent.map(kind)).toEqual(['GetObjectCommand']);
    expect(h.sent[0]!.input.Key).toBe(`tenants/${A}/branding/icons/${V}/icon-192.png`);
  });

  it('answers too_large past maxBytes and undefined on 404 or NoSuchKey', async () => {
    const big = build(() => Promise.resolve(body([1, 2], [3, 4])));
    await expect(big.storage.readIconBytes(A, V, 'icon-192', 3)).resolves.toBe('too_large');
    const gone = build(() => Promise.reject(failing(404)));
    await expect(gone.storage.readIconBytes(A, V, 'icon-192')).resolves.toBeUndefined();
    const none = build(() => Promise.reject(failing(400, 'NoSuchKey')));
    await expect(none.storage.readIconBytes(A, V, 'icon-192')).resolves.toBeUndefined();
  });

  it('rejects a bad version, name or tenant before sending anything', async () => {
    const h = build(() => Promise.resolve(body([1])));
    await expect(h.storage.readIconBytes(A, 'ABCDEF0123456789ABCD', 'icon-192')).rejects.toThrow(
      BrandingKeyError,
    );
    await expect(h.storage.readIconBytes(A, V, 'icon-1024' as never)).rejects.toThrow(
      BrandingKeyError,
    );
    await expect(h.storage.readIconBytes('not-a-uuid', V, 'icon-192')).rejects.toThrow(
      BrandingKeyError,
    );
    expect(h.sent).toEqual([]);
  });

  it('turns a store failure into the fixed 503', async () => {
    const h = build(() => Promise.reject(failing(500)));
    await expect(h.storage.readIconBytes(A, V, 'icon-192')).rejects.toMatchObject({
      status: 503,
      code: 'STORAGE_UNAVAILABLE',
    });
  });
});
