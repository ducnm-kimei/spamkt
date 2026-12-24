import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it } from 'vitest';
import {
  MediaStorage,
  MediaStorageError,
  AVATAR_KINDS,
} from '../../src/platform/storage/media-storage.js';

const storage = new MediaStorage(
  {
    endpoint: 'http://127.0.0.1:9',
    publicEndpoint: 'http://storage.test',
    bucket: 'b',
    region: 'us-east-1',
    accessKeyId: 'k',
    secretAccessKey: () => 's',
  },
  'test',
);
const tenant = uuidv7();
const account = uuidv7();
const message = uuidv7();
const attachment = uuidv7();
const hash = '0123456789abcdef0123456789abcdef';
const ext = 'abc_DEF-123';
const avatar = () => storage.avatarKey(tenant, account, 'user', ext, hash);
const media = () => storage.mediaKey(tenant, '2026-12-31', message, attachment);
const invalid = { code: 'invalid_key' };

describe('avatar storage keys', () => {
  it('lists the avatar kinds', () => {
    expect([...AVATAR_KINDS]).toEqual(['user', 'group']);
  });

  it('lower-cases ids and builds the exact key', () => {
    const key = storage.avatarKey(tenant.toUpperCase(), account.toUpperCase(), 'user', ext, hash);
    expect(key).toBe(`tenants/${tenant}/avatars/${account}/user/${ext}/${hash}.webp`);
    expect(() => storage.assertAvatarKey(tenant, key)).not.toThrow();
    expect(() =>
      storage.assertAvatarKey(tenant, storage.avatarKey(tenant, account, 'group', '1', hash)),
    ).not.toThrow();
  });

  it('rejects bad input-driven parts', () => {
    const bad: (() => string)[] = [
      () => storage.avatarKey('nope', account, 'user', ext, hash),
      () => storage.avatarKey(tenant, 'nope', 'user', ext, hash),
      () => storage.avatarKey(tenant, account, 'admin' as 'user', ext, hash),
      () => storage.avatarKey(tenant, account, 'user', '..', hash),
      () => storage.avatarKey(tenant, account, 'user', 'a..b/c', hash),
      () => storage.avatarKey(tenant, account, 'user', 'a'.repeat(65), hash),
      () => storage.avatarKey(tenant, account, 'user', 'a/b', hash),
      () => storage.avatarKey(tenant, account, 'user', 'a b', hash),
      () => storage.avatarKey(tenant, account, 'user', '', hash),
      () => storage.avatarKey(tenant, account, 'user', ext, hash.toUpperCase()),
      () => storage.avatarKey(tenant, account, 'user', ext, hash.slice(1)),
      () => storage.avatarKey(tenant, account, 'user', ext, `${hash}0`),
    ];
    for (const fn of bad) expect(fn).toThrow(MediaStorageError);
    for (const fn of bad) expect(fn).toThrow(expect.objectContaining(invalid));
  });

  it('accepts a 64-char external id', () => {
    expect(() => storage.avatarKey(tenant, account, 'user', 'a'.repeat(64), hash)).not.toThrow();
  });

  it('rejects malformed keys in assertAvatarKey', () => {
    const key = avatar();
    const bad = [
      key.replace(tenant, uuidv7()),
      key.replace(`/${ext}/`, '/../'),
      key.replace('/user/', '/admin/'),
      key.replace(`/${ext}/`, `/${'a'.repeat(65)}/`),
      key.replace(`/${ext}/`, '/a b/'),
      key.replace(`/${ext}/`, '/a%2Fb/'),
      key.replace(hash, hash.toUpperCase()),
      key.replace(hash, hash.slice(1)),
      key.replace(hash, `${hash}0`),
      key.replace('.webp', '.jpg'),
      `${key}\n`,
      `tenants/${tenant}/branding/${account}/user/${ext}/${hash}.webp`,
      `x/${key}`,
    ];
    for (const value of bad)
      expect(() => storage.assertAvatarKey(tenant, value)).toThrow(
        expect.objectContaining(invalid),
      );
  });

  it('keeps media and avatar shapes disjoint', () => {
    expect(() => storage.assertMediaKey(tenant, avatar())).toThrow(MediaStorageError);
    expect(() => storage.assertAvatarKey(tenant, media())).toThrow(MediaStorageError);
  });

  it('rejects foreign tenants for both shapes on put/delete/read', async () => {
    const other = uuidv7();
    for (const key of [avatar(), media()]) {
      const foreign = key.replace(tenant, other);
      await expect(
        storage.putObject(tenant, foreign, Uint8Array.of(1), 'image/webp'),
      ).rejects.toMatchObject(invalid);
      await expect(storage.deleteObject(tenant, foreign)).rejects.toMatchObject(invalid);
      await expect(storage.createReadUrl(tenant, foreign, 'image/webp')).rejects.toMatchObject(
        invalid,
      );
    }
  });

  it('rejects an avatar key with an invalid shape under the avatar prefix', async () => {
    const broken = `tenants/${tenant}/avatars/${account}/user/${ext}/${hash}.png`;
    await expect(storage.deleteObject(tenant, broken)).rejects.toMatchObject(invalid);
  });

  it('getObject stays media-only', async () => {
    await expect(storage.getObject(tenant, avatar())).rejects.toMatchObject(invalid);
  });

  it('signs a short-lived inline webp read URL', async () => {
    const url = await storage.createReadUrl(tenant, avatar(), 'image/webp');
    expect(url.startsWith('http://storage.test/b/tenants/')).toBe(true);
    expect(url).toContain('X-Amz-Expires=300');
    expect(url).toContain('response-content-type=image%2Fwebp');
    expect(url).toContain('response-content-disposition=inline');
  });
});
