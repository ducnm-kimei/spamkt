// S2-18c (US-ADM-07, Q-25 (b)): strict queries and responses of the Super Admin channel health API.
import { describe, expect, it } from 'vitest';
import { SESSION_STATES } from './messaging.ts';
import {
  PLATFORM_CHANNEL_HEALTH_FILTERS,
  platformChannelHealthAccountSchema,
  platformChannelHealthListSchema,
  platformChannelHealthQuerySchema,
  platformChannelHealthTenantQuerySchema,
  platformChannelHealthTenantSchema,
  platformChannelHealthTenantDetailSchema,
} from './platform-channel-health.ts';
import { TENANT_SEARCH_MAX_LENGTH } from './platform-tenants.ts';

const id = '019a52a0-0000-7000-8000-000000000001';
const at = '2026-11-05T12:00:00.000Z';
const byState = Object.fromEntries(SESSION_STATES.map((s) => [s, 0]));
const overview = { total: 0, byState, drops24h: 0, unconfirmed: 0 };
const tenantItem = {
  tenantId: id,
  name: 'Spa',
  slug: 'spa-1',
  status: 'active',
  accounts: 1,
  byState: { ...byState, connected: 1 },
  unconfirmed: 0,
  drops24h: 0,
  lastEventNewest: at,
  lastEventOldest: null,
};
const account = {
  channelAccountId: id,
  kind: 'zalo_personal',
  sessionState: 'connected',
  statusReason: null,
  closeCode: null,
  statusChangedAt: at,
  lastEventAt: null,
  lastProbeAt: at,
  unconfirmed: false,
  drops24h: 0,
};

describe('platform channel health queries', () => {
  it('defaults to the unhealthy filter and 50 rows', () => {
    expect(platformChannelHealthQuerySchema.parse({})).toEqual({ filter: 'unhealthy', limit: 50 });
    expect(platformChannelHealthTenantQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(PLATFORM_CHANNEL_HEALTH_FILTERS).toEqual([
      'unhealthy',
      'all',
      'unconfirmed',
      ...SESSION_STATES,
    ]);
    for (const filter of PLATFORM_CHANNEL_HEALTH_FILTERS) {
      expect(platformChannelHealthQuerySchema.parse({ filter }).filter).toBe(filter);
    }
    expect(
      platformChannelHealthQuerySchema.parse({ limit: '100', q: '  spa  ', cursor: id }),
    ).toEqual({
      filter: 'unhealthy',
      limit: 100,
      q: 'spa',
      cursor: id,
    });
  });

  it.each([
    { extra: 'x' },
    { limit: '0' },
    { limit: '101' },
    { limit: '1e2' },
    { limit: 5 },
    { filter: 'broken' },
    { filter: 'healthy' },
    { cursor: 'nope' },
    { q: 'x'.repeat(TENANT_SEARCH_MAX_LENGTH + 1) },
    { q: '   ' },
    { status: 'active' },
  ])('refuses %j', (query) => {
    expect(platformChannelHealthQuerySchema.safeParse(query).success).toBe(false);
  });

  it.each([{ filter: 'all' }, { q: 'spa' }, { limit: '0' }, { limit: '1e2' }, { cursor: 'x' }])(
    'the tenant query refuses %j',
    (query) => {
      expect(platformChannelHealthTenantQuerySchema.safeParse(query).success).toBe(false);
    },
  );

  it('accepts a search of exactly the maximum length', () => {
    const q = 'x'.repeat(TENANT_SEARCH_MAX_LENGTH);
    expect(platformChannelHealthQuerySchema.parse({ q }).q).toBe(q);
  });
});

describe('platform channel health responses', () => {
  it('parse the documented shapes', () => {
    expect(
      platformChannelHealthListSchema.parse({
        asOf: at,
        overview,
        items: [tenantItem],
        nextCursor: null,
      }),
    ).toBeTruthy();
    expect(
      platformChannelHealthTenantDetailSchema.parse({
        asOf: at,
        tenant: { id, name: 'Spa', slug: 'spa-1', status: 'suspended' },
        items: [account],
        nextCursor: id,
      }),
    ).toBeTruthy();
  });

  it.each(['branchId', 'branchName', 'displayName', 'selfUid', 'sessionEnc'])(
    'refuse an extra %s key everywhere',
    (key) => {
      expect(platformChannelHealthAccountSchema.safeParse({ ...account, [key]: 'x' }).success).toBe(
        false,
      );
      expect(
        platformChannelHealthTenantSchema.safeParse({ ...tenantItem, [key]: 'x' }).success,
      ).toBe(false);
      expect(
        platformChannelHealthListSchema.safeParse({
          asOf: at,
          overview: { ...overview, [key]: 'x' },
          items: [],
          nextCursor: null,
        }).success,
      ).toBe(false);
      expect(
        platformChannelHealthTenantDetailSchema.safeParse({
          asOf: at,
          tenant: { id, name: 'Spa', slug: 'spa-1', status: 'active', [key]: 'x' },
          items: [],
          nextCursor: null,
        }).success,
      ).toBe(false);
    },
  );

  it('refuse a missing or extra state, a negative count and a bad reason or close code', () => {
    const missing = Object.fromEntries(Object.entries(byState).filter(([s]) => s !== 'blocked'));
    for (const states of [missing, { ...byState, removed: 0 }, { ...byState, connected: -1 }]) {
      expect(
        platformChannelHealthListSchema.safeParse({
          asOf: at,
          overview: { ...overview, byState: states },
          items: [],
          nextCursor: null,
        }).success,
      ).toBe(false);
    }
    for (const bad of [
      { statusReason: 'Not A Code' },
      { closeCode: 999 },
      { closeCode: 5000 },
      { drops24h: 1.5 },
      { statusChangedAt: 'yesterday' },
      { kind: 'sms' },
    ]) {
      expect(platformChannelHealthAccountSchema.safeParse({ ...account, ...bad }).success).toBe(
        false,
      );
    }
  });
});
