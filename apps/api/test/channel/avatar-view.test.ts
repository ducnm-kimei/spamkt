import { describe, expect, it, vi } from 'vitest';
import { signAvatar, signAvatars } from '../../src/modules/channel/avatar-view.js';

const tenant = '018f0000-0000-7000-8000-000000000001';
const fake = (impl?: (t: string, k: string, m: string) => Promise<string>) => {
  const createReadUrl = vi.fn(impl ?? ((_t: string, k: string) => Promise.resolve(`url:${k}`)));
  return { createReadUrl };
};

describe('avatar url signing', () => {
  it('returns null without storage or key and never signs', async () => {
    const storage = fake();
    await expect(signAvatar(null, tenant, 'k')).resolves.toBeNull();
    await expect(signAvatar(storage, tenant, null)).resolves.toBeNull();
    await expect(signAvatars(null, tenant, ['a', null])).resolves.toEqual([null, null]);
    expect(storage.createReadUrl).not.toHaveBeenCalled();
  });

  it('signs with tenant, key and image/webp, preserving order', async () => {
    const storage = fake();
    await expect(signAvatars(storage, tenant, ['b', null, 'a'])).resolves.toEqual([
      'url:b',
      null,
      'url:a',
    ]);
    expect(storage.createReadUrl).toHaveBeenCalledWith(tenant, 'b', 'image/webp');
    expect(storage.createReadUrl).toHaveBeenCalledWith(tenant, 'a', 'image/webp');
  });

  it('signs equal keys once per call', async () => {
    const storage = fake();
    const urls = await signAvatars(storage, tenant, ['a', 'a', 'a']);
    expect(urls).toEqual(['url:a', 'url:a', 'url:a']);
    expect(storage.createReadUrl).toHaveBeenCalledTimes(1);
  });

  it('uses a fresh cache for each call', async () => {
    const storage = fake();
    await signAvatars(storage, tenant, ['a']);
    await signAvatars(storage, tenant, ['a']);
    expect(storage.createReadUrl).toHaveBeenCalledTimes(2);
  });

  it('reuses a supplied cache', async () => {
    const storage = fake();
    const cache = new Map<string, Promise<string | null>>();
    await signAvatar(storage, tenant, 'a', cache);
    await signAvatar(storage, tenant, 'a', cache);
    expect(storage.createReadUrl).toHaveBeenCalledTimes(1);
  });

  it('turns a failing signature into null without throwing', async () => {
    const storage = fake((_t, k) =>
      k === 'bad' ? Promise.reject(new Error('secret detail')) : Promise.resolve(`url:${k}`),
    );
    await expect(signAvatars(storage, tenant, ['a', 'bad', 'c'])).resolves.toEqual([
      'url:a',
      null,
      'url:c',
    ]);
  });
});
