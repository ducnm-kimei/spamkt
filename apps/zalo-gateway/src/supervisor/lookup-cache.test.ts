// The RAM cache of successful phone lookups (S11-01b): scope and generation in every key, fixed TTL
// from completion, bounded, coalesced, and never repopulated by a retired lookup.
import type { PhoneLookupRequest, PhoneLookupResult } from '@spamkt/shared';
import { describe, expect, it, vi } from 'vitest';
import { LOOKUP_CACHE_MAX, LOOKUP_CACHE_MS, LookupCache } from './lookup-cache.js';

const TENANT = '0199c000-0000-7000-8000-000000000001';
const OTHER_TENANT = '0199c000-0000-7000-8000-000000000002';
const A = '0199c000-0000-7000-8000-0000000000a1';
const B = '0199c000-0000-7000-8000-0000000000b2';
const request = (over: Partial<PhoneLookupRequest> = {}): PhoneLookupRequest => ({
  tenantId: TENANT,
  channelAccountId: A,
  phone: '+84912345678',
  ...over,
});
const found = (r: PhoneLookupRequest, uid = 'uid-1'): PhoneLookupResult => ({
  ...r,
  status: 'found',
  uid,
  globalId: null,
});

function setup() {
  let now = 0;
  const cache = new LookupCache(() => now);
  return { cache, tick: (ms: number) => void (now += ms) };
}
const loader = (result: PhoneLookupResult) => vi.fn(async () => result);

describe('LookupCache', () => {
  it('keeps a found result for a fixed 10 minutes from completion, never sliding', async () => {
    const { cache, tick } = setup();
    const gate = Promise.withResolvers<PhoneLookupResult>();
    const slow = cache.get(request(), 1, () => gate.promise);
    tick(60_000); // the time the lookup took does not count against the TTL
    gate.resolve(found(request()));
    await slow;
    const load = loader(found(request(), 'uid-2'));
    tick(LOOKUP_CACHE_MS - 1);
    await expect(cache.get(request(), 1, load)).resolves.toMatchObject({ uid: 'uid-1' });
    expect(load).not.toHaveBeenCalled();
    tick(1); // the hit above did not extend it
    await expect(cache.get(request(), 1, load)).resolves.toMatchObject({ uid: 'uid-2' });
    expect(load).toHaveBeenCalledOnce();
  });

  it.each([
    ['not_found', { status: 'not_found' }],
    ['blocked', { status: 'blocked' }],
    ['rate_limited', { status: 'rate_limited' }],
    ['not_connected', { status: 'not_connected' }],
    ['failed', { status: 'failed', reason: 'timeout' }],
  ] as const)('never caches %s', async (_name, outcome) => {
    const { cache } = setup();
    const load = loader({ ...request(), ...outcome });
    await expect(cache.get(request(), 1, load)).resolves.toEqual({ ...request(), ...outcome });
    await cache.get(request(), 1, load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(0);
  });

  it('answers a sanitized failure for a thrown or a foreign result and caches neither', async () => {
    const { cache } = setup();
    await expect(
      cache.get(request(), 1, () => Promise.reject(new Error('+84912345678 secret'))),
    ).resolves.toEqual({ ...request(), status: 'failed', reason: 'provider_error' });
    for (const foreign of [
      found(request({ channelAccountId: B })),
      found(request({ tenantId: OTHER_TENANT })),
      found(request({ phone: '+84912345679' })),
      { ...request(), status: 'found' } as unknown as PhoneLookupResult,
    ]) {
      await expect(cache.get(request(), 1, loader(foreign))).resolves.toEqual({
        ...request(),
        status: 'failed',
        reason: 'malformed_result',
      });
    }
    expect(cache.size).toBe(0);
  });

  it('separates tenant, account, phone and session generation', async () => {
    const { cache } = setup();
    const variants: [PhoneLookupRequest, number, string][] = [
      [request(), 1, 'uid-a'],
      [request({ channelAccountId: B }), 1, 'uid-b'], // same phone, another account's UID
      [request({ tenantId: OTHER_TENANT }), 1, 'uid-t'],
      [request({ phone: '+6591234567' }), 1, 'uid-sg'],
      [request(), 2, 'uid-new-session'],
    ];
    for (const [r, generation, uid] of variants) {
      await expect(cache.get(r, generation, loader(found(r, uid)))).resolves.toMatchObject({ uid });
    }
    const unused = loader(found(request(), 'unused'));
    for (const [r, generation, uid] of variants) {
      await expect(cache.get(r, generation, unused)).resolves.toMatchObject({ uid });
    }
    expect(unused).not.toHaveBeenCalled();
  });

  it('coalesces identical concurrent misses into one lookup', async () => {
    const { cache } = setup();
    const gate = Promise.withResolvers<PhoneLookupResult>();
    const load = vi.fn(() => gate.promise);
    const all = [1, 2, 3].map(() => cache.get(request(), 1, load));
    gate.resolve(found(request()));
    for (const result of await Promise.all(all)) expect(result).toMatchObject({ uid: 'uid-1' });
    expect(load).toHaveBeenCalledOnce();
  });

  it('holds at most 5000 entries, evicting the oldest', async () => {
    const { cache } = setup();
    const phone = (i: number) => request({ phone: `+8491${String(i).padStart(7, '0')}` });
    for (let i = 0; i <= LOOKUP_CACHE_MAX; i++) {
      await cache.get(phone(i), 1, loader(found(phone(i))));
    }
    expect(LOOKUP_CACHE_MAX).toBe(5_000);
    expect(cache.size).toBe(LOOKUP_CACHE_MAX);
    const newest = loader(found(phone(LOOKUP_CACHE_MAX)));
    await cache.get(phone(LOOKUP_CACHE_MAX), 1, newest);
    expect(newest).not.toHaveBeenCalled();
    const evicted = loader(found(phone(0)));
    await cache.get(phone(0), 1, evicted);
    expect(evicted).toHaveBeenCalledOnce();
  });

  it('invalidates one account only', async () => {
    const { cache } = setup();
    const other = request({ channelAccountId: B });
    await cache.get(request(), 1, loader(found(request())));
    await cache.get(other, 1, loader(found(other)));
    cache.invalidate(A.toUpperCase());
    expect(cache.size).toBe(1);
    const unused = loader(found(other));
    await cache.get(other, 1, unused);
    expect(unused).not.toHaveBeenCalled();
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it('a retired lookup neither repopulates the cache nor removes the newer pending one', async () => {
    const { cache } = setup();
    const stale = Promise.withResolvers<PhoneLookupResult>();
    const fresh = Promise.withResolvers<PhoneLookupResult>();
    const first = cache.get(request(), 1, () => stale.promise);
    cache.invalidate(A);
    const second = cache.get(request(), 1, () => fresh.promise);
    stale.resolve(found(request(), 'uid-stale'));
    await first;
    expect(cache.size).toBe(0);
    const unused = loader(found(request(), 'unused'));
    const joined = cache.get(request(), 1, unused); // the newer pending entry is still there
    fresh.resolve(found(request(), 'uid-fresh'));
    await expect(second).resolves.toMatchObject({ uid: 'uid-fresh' });
    await expect(joined).resolves.toMatchObject({ uid: 'uid-fresh' });
    expect(unused).not.toHaveBeenCalled();
    await expect(cache.get(request(), 1, unused)).resolves.toMatchObject({ uid: 'uid-fresh' });
  });
});
