// @vitest-environment node
import {
  SESSION_STATES,
  platformChannelHealthListSchema,
  platformPlanListResponseSchema,
  platformTenantDetailSchema,
  platformTenantListResponseSchema,
  platformChannelHealthTenantDetailSchema,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  PLATFORM_FIXTURE_PATTERNS,
  PLATFORM_FIXTURE_TENANT_ID,
  platformFixture,
} from './ui-shots-platform-fixtures.mjs';

const AS_OF = '2026-11-26T02:42:00.000Z';
const TENANT_B = '0199f000-0000-7000-8000-00000000e102';

describe('ui-shots platform fixture', () => {
  it('intercepts platform requests only and uses the stable tenant id', () => {
    expect(PLATFORM_FIXTURE_PATTERNS).toEqual(['**/api/platform/**']);
    expect(PLATFORM_FIXTURE_TENANT_ID).toBe('0199f000-0000-7000-8000-00000000e101');
  });

  it('refreshes a fake platform session for screenshots', () => {
    expect(platformFixture('/api/platform/auth/refresh', 'POST')).toEqual({
      status: 200,
      body: { accessToken: 'ui-shots-fake-token' },
    });
  });

  it('returns a strict list response independent of query parameters', () => {
    const response = platformFixture('/api/platform/channel-health', 'GET')!;
    expect(response.status).toBe(200);
    const list = platformChannelHealthListSchema.parse(response.body);
    expect(list).toMatchObject({
      asOf: AS_OF,
      nextCursor: null,
      overview: { total: 4, drops24h: 3, unconfirmed: 0 },
    });
    expect(
      list.items.map(({ tenantId, name, slug, accounts }) => ({ tenantId, name, slug, accounts })),
    ).toEqual([
      { tenantId: PLATFORM_FIXTURE_TENANT_ID, name: 'Spa Mẫu A', slug: 'spa-mau-a', accounts: 3 },
      { tenantId: TENANT_B, name: 'Spa Mẫu B', slug: 'spa-mau-b', accounts: 1 },
    ]);
    expect(
      platformFixture('/api/platform/channel-health?filter=all&q=spa&cursor=ignored', 'GET'),
    ).toEqual(response);
  });

  it('returns strict tenant details with the required states, reasons and safe account codes', () => {
    const response = platformFixture(
      `/api/platform/channel-health/tenants/${PLATFORM_FIXTURE_TENANT_ID}?cursor=ignored`,
      'GET',
    )!;
    expect(response.status).toBe(200);
    const detail = platformChannelHealthTenantDetailSchema.parse(response.body);
    expect(detail).toMatchObject({
      asOf: AS_OF,
      tenant: {
        id: PLATFORM_FIXTURE_TENANT_ID,
        name: 'Spa Mẫu A',
        slug: 'spa-mau-a',
        status: 'active',
      },
      nextCursor: null,
    });
    expect(
      detail.items.map(
        ({ channelAccountId, sessionState, statusReason, closeCode, drops24h, unconfirmed }) => ({
          code: channelAccountId.slice(-4),
          sessionState,
          statusReason,
          closeCode,
          drops24h,
          unconfirmed,
        }),
      ),
    ).toEqual([
      {
        code: 'ca01',
        sessionState: 'connected',
        statusReason: null,
        closeCode: null,
        drops24h: 0,
        unconfirmed: false,
      },
      {
        code: 'ca02',
        sessionState: 'taken_over',
        statusReason: 'taken_over',
        closeCode: 3000,
        drops24h: 2,
        unconfirmed: false,
      },
      {
        code: 'ca03',
        sessionState: 'blocked',
        statusReason: 'credentials_invalid',
        closeCode: null,
        drops24h: 1,
        unconfirmed: false,
      },
    ]);
  });

  it('reconciles tenant and overview counters with all account details', () => {
    const list = platformChannelHealthListSchema.parse(
      platformFixture('/api/platform/channel-health', 'GET')!.body,
    );
    const accounts = list.items.flatMap((row) => {
      const response = platformFixture(
        `/api/platform/channel-health/tenants/${row.tenantId}`,
        'GET',
      )!;
      expect(response.status).toBe(200);
      const detail = platformChannelHealthTenantDetailSchema.parse(response.body);
      expect(detail.asOf).toBe(list.asOf);
      expect(detail.nextCursor).toBeNull();
      expect(detail.tenant).toEqual({
        id: row.tenantId,
        name: row.name,
        slug: row.slug,
        status: row.status,
      });
      expect(row.accounts).toBe(detail.items.length);
      expect(row.drops24h).toBe(detail.items.reduce((sum, item) => sum + item.drops24h, 0));
      expect(row.unconfirmed).toBe(detail.items.filter((item) => item.unconfirmed).length);
      for (const state of SESSION_STATES) {
        expect(row.byState[state]).toBe(
          detail.items.filter((item) => item.sessionState === state).length,
        );
      }
      const events = detail.items
        .flatMap((item) => (item.lastEventAt ? [item.lastEventAt] : []))
        .sort();
      expect(row.lastEventOldest).toBe(events.at(0) ?? null);
      expect(row.lastEventNewest).toBe(events.at(-1) ?? null);
      return detail.items;
    });
    expect(accounts).toHaveLength(4);
    expect(new Set(accounts.map((item) => item.channelAccountId)).size).toBe(4);
    expect(accounts.map((item) => item.channelAccountId.slice(-4))).toEqual([
      'ca01',
      'ca02',
      'ca03',
      'ca04',
    ]);
    expect(list.overview.total).toBe(list.items.reduce((sum, row) => sum + row.accounts, 0));
    expect(list.overview.drops24h).toBe(list.items.reduce((sum, row) => sum + row.drops24h, 0));
    expect(list.overview.unconfirmed).toBe(0);
    for (const state of SESSION_STATES) {
      expect(list.overview.byState[state]).toBe(
        list.items.reduce((sum, row) => sum + row.byState[state], 0),
      );
    }
  });

  it.each([
    ['/api/platform/channel-health', 'POST'],
    ['/api/platform/auth/refresh', 'GET'],
    ['/api/platform/channel-health/tenants/0199f000-0000-7000-8000-00000000e199', 'GET'],
    ['/api/platform/tenants', 'POST'],
    ['/api/platform/tenants/0199f000-0000-7000-8000-00000000e102', 'GET'],
    ['/api/platform/tenants/0199f000-0000-7000-8000-00000000e1ff', 'GET'],
  ])('does not handle %s (%s)', (path, method) => {
    expect(platformFixture(path, method)).toBeUndefined();
  });

  it('serves a valid tenant list with one suspended tenant', () => {
    const res = platformFixture('/api/platform/tenants', 'GET');
    expect(res?.status).toBe(200);
    const list = platformTenantListResponseSchema.parse(res?.body);
    expect(list.items).toHaveLength(2);
    expect(list.items.filter((t) => t.status === 'suspended')).toHaveLength(1);
  });

  it('serves a valid detail for tenant A and the plan list', () => {
    const detail = platformFixture(`/api/platform/tenants/${PLATFORM_FIXTURE_TENANT_ID}`, 'GET');
    expect(platformTenantDetailSchema.parse(detail?.body).id).toBe(PLATFORM_FIXTURE_TENANT_ID);
    const plans = platformFixture('/api/platform/plans', 'GET');
    expect(platformPlanListResponseSchema.parse(plans?.body).items).toHaveLength(2);
  });
});
