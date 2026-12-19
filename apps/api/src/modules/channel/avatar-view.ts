import type { MediaStorage } from '../../platform/storage/media-storage.js';

export type AvatarUrlCache = Map<string, Promise<string | null>>;

type Signer = Pick<MediaStorage, 'createReadUrl'>;

/** Short-lived read URL for a stored avatar; any failure yields `null` (no throw, no log). */
export function signAvatar(
  storage: Signer | null,
  tenantId: string,
  key: string | null,
  cache?: AvatarUrlCache,
): Promise<string | null> {
  if (storage === null || key === null) return Promise.resolve(null);
  const hit = cache?.get(key);
  if (hit) return hit;
  const pending = Promise.resolve()
    .then(() => storage.createReadUrl(tenantId, key, 'image/webp'))
    .catch(() => null);
  cache?.set(key, pending);
  return pending;
}

export function signAvatars(
  storage: Signer | null,
  tenantId: string,
  keys: readonly (string | null)[],
): Promise<(string | null)[]> {
  const cache: AvatarUrlCache = new Map();
  return Promise.all(keys.map((key) => signAvatar(storage, tenantId, key, cache)));
}
