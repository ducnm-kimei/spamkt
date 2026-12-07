import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());
it('real Workbox cleanup preserves customer caches when the staff worker updates later', async () => {
  const scope = 'https://demo.spa.localhost/';
  const keys = new Set(['khach-shell-b1', 'khach-static-b1', `workbox-old-precache-v1-${scope}`]);
  const listeners = new Map<
    string,
    (event: { waitUntil(promise: Promise<unknown>): void }) => void
  >();
  const caches = { keys: async () => [...keys], delete: async (name: string) => keys.delete(name) };
  vi.stubGlobal('caches', caches);
  vi.stubGlobal('self', {
    registration: { scope },
    caches,
    addEventListener: (
      type: string,
      listener: (event: { waitUntil(promise: Promise<unknown>): void }) => void,
    ) => listeners.set(type, listener),
  });
  // Use Workbox's actual current name rather than assuming its version or scope suffix.
  const { cacheNames } = await import('workbox-core');
  const currentPrecache = cacheNames.precache;
  keys.add(currentPrecache);
  const { cleanupOutdatedCaches } = await import('workbox-precaching');
  cleanupOutdatedCaches();
  const waits: Promise<unknown>[] = [];
  listeners.get('activate')?.({
    waitUntil: (promise) => {
      waits.push(promise);
    },
  });
  expect(waits).toHaveLength(1);
  await Promise.all(waits);
  expect([...keys]).toEqual(['khach-shell-b1', 'khach-static-b1', currentPrecache]);
});
