import { describe, expect, it } from 'vitest';
import { isPlatformBlockedGlobalId, PLATFORM_BLOCKED_GLOBAL_IDS } from './blocked-contacts.ts';

describe('platform blocked contacts', () => {
  it('blocks the Zalo system account by globalId only', () => {
    expect(isPlatformBlockedGlobalId('SI3CK9AF63A7AJAI2BO5GLABA8IAQQ80')).toBe(true);
    expect(isPlatformBlockedGlobalId('si3ck9af63a7ajai2bo5glaba8iaqq80')).toBe(false);
    expect(isPlatformBlockedGlobalId('OTHER')).toBe(false);
    expect(isPlatformBlockedGlobalId(null)).toBe(false);
    expect(isPlatformBlockedGlobalId(undefined)).toBe(false);
  });
  it('lists only well-formed ids and is frozen', () => {
    expect(Object.isFrozen(PLATFORM_BLOCKED_GLOBAL_IDS)).toBe(true);
    for (const id of PLATFORM_BLOCKED_GLOBAL_IDS) expect(id).toMatch(/^[A-Z0-9]{8,64}$/);
  });
});
